import type { FastifyInstance } from 'fastify';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { LEAD_SOURCES, LEAD_STATUS } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { assertCrmAccess, crmScope } from '../../middleware/access.js';
import { invalidateCrm } from '../../utils/cache.js';
import { major, sendCsv } from '../../utils/csv.js';
import { conflict } from '../../utils/errors.js';
import { listForExport, listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import { audit, createdMeta, encode, getRecord, nextCode, notify, propagate, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { searchTokens } from '../../utils/search.js';
import { archiveRoutes } from '../archive.js';
import { getSettings } from '../settings/service.js';
import { getOwned, resolveAssignee } from './shared.js';

// "converted" is only reachable through the convert endpoint.
const EDITABLE_STATUS = LEAD_STATUS.filter((x) => x !== 'converted');
const fields: s.Props = {
  fullName: s.text(120), companyName: s.optText(160), email: s.optEmail, phone: s.optText(30), source: s.oneOf(LEAD_SOURCES), service: s.optText(160),
  estimatedValue: s.money, assignedTo: s.id, status: s.oneOf(EDITABLE_STATUS), nextFollowUpDate: s.optDate, notes: s.optText(4000),
};
const item = s.obj({ ...s.META, ...s.ARCHIVE, ...s.asOutput(fields), leadCode: s.out.s, assignedToName: s.out.s, customerId: s.out.ns, convertedAt: s.out.ns });
const col = () => db().collection('leads');
const tokens = (l: DocumentData) => searchTokens(l.fullName, l.companyName, l.leadCode, l.email, l.phone);

export async function leadRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'crm.access' }, schema: { querystring: listQuerySchema('leads'), response: s.okList(item) } },
    async (req) => s.sendList(await runList('leads', req.query as ListQuery, crmScope(req.user))));

  app.get('/export', { config: { perm: 'crm.access', export: true }, schema: { querystring: listQuerySchema('leads') } }, async (req, reply) => {
    const [rows, { currency }] = await Promise.all([listForExport('leads', req.query as ListQuery, crmScope(req.user)), getSettings()]);
    return sendCsv(reply, 'leads', [
      ['Lead ID', (l) => l.leadCode], ['Full name', (l) => l.fullName], ['Company', (l) => l.companyName], ['Email', (l) => l.email], ['Phone', (l) => l.phone],
      ['Source', (l) => l.source], ['Interested service', (l) => l.service], [`Estimated value (${currency})`, (l) => major(l.estimatedValue, currency)],
      ['Assigned to', (l) => l.assignedToName], ['Status', (l) => l.status], ['Next follow-up', (l) => l.nextFollowUpDate], ['Created at', (l) => l.createdAt], ['Notes', (l) => l.notes],
    ], rows);
  });

  app.post('/', { config: { perm: 'crm.access' }, schema: { body: s.body(fields, ['fullName', 'source']), response: s.okId } }, async (req) => {
    const b = req.body as DocumentData;
    const assignee = await resolveAssignee(req.user, b.assignedTo);
    const ref = col().doc();
    await db().runTransaction(async (tx) => {
      const { code, commit } = await nextCode(tx, 'LEAD');
      commit();
      const data: DocumentData = { estimatedValue: 0, status: 'new', ...encode(b), ...assignee, leadCode: code };
      tx.create(ref, { ...data, searchTokens: tokens(data), customerId: null, convertedAt: null, archived: false, archivedAt: null, ...createdMeta(req.user) });
      audit(tx, req.user, { action: 'create', entity: 'leads', entityId: ref.id, summary: `Added lead ${data.fullName} (${code})` });
      if (assignee.assignedTo !== req.user.uid) notify(tx, [assignee.assignedTo], { title: 'New lead assigned', body: data.fullName, link: '/crm/leads' });
    });
    await invalidateCrm(assignee.assignedTo);
    return s.send({ id: ref.id });
  });

  app.get('/:id', { config: { perm: 'crm.access' }, schema: { params: s.idParams, response: s.ok(item) } },
    async (req) => s.send(await getOwned(req.user, 'leads', (req.params as { id: string }).id, 'Lead')));

  app.patch('/:id', { config: { perm: 'crm.access' }, schema: { params: s.idParams, body: s.patch(fields), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = encode(req.body as object);
    const assignee = input.assignedTo ? await resolveAssignee(req.user, input.assignedTo) : null;
    const before = await db().runTransaction(async (tx) => {
      const current = await getRecord('leads', id, 'Lead', tx);
      assertCrmAccess(req.user, current, 'Lead');
      if (current.status === 'converted' && input.status) throw conflict('A converted lead cannot change status.');
      const merged = { ...current, ...input };
      tx.update(col().doc(id), { ...input, ...assignee, searchTokens: tokens(merged), ...updatedMeta(req.user) });
      audit(tx, req.user, { action: 'update', entity: 'leads', entityId: id, summary: `Updated lead ${merged.fullName}`, fields: Object.keys(input) });
      if (assignee && assignee.assignedTo !== current.assignedTo && assignee.assignedTo !== req.user.uid) notify(tx, [assignee.assignedTo], { title: 'Lead assigned to you', body: merged.fullName, link: '/crm/leads' });
      return current;
    });
    if (input.fullName && input.fullName !== before.fullName) {
      await Promise.all([propagate('activities', 'relatedId', id, { relatedName: input.fullName }), before.customerId ? null : propagate('deals', 'leadId', id, { relatedName: input.fullName })]);
    }
    await invalidateCrm(before.assignedTo, assignee?.assignedTo);
    return s.send({ id });
  });

  app.post('/:id/convert', { config: { perm: 'crm.access' }, schema: { params: s.idParams, response: s.ok(s.obj({ customerId: s.out.s, contactId: s.out.s })) } }, async (req) => {
    const { id } = req.params as { id: string };
    const customerRef = db().collection('customers').doc(), contactRef = db().collection('contacts').doc();
    // One transaction: the status check and all writes succeed together, so a lead can only be converted once.
    const lead = await db().runTransaction(async (tx) => {
      const l = await getRecord('leads', id, 'Lead', tx);
      assertCrmAccess(req.user, l, 'Lead');
      if (l.status === 'converted') throw conflict('This lead has already been converted.');
      if (l.archived) throw conflict('Restore this lead before converting it.');
      if (l.status !== 'qualified') throw conflict('Only qualified leads can be converted.');
      const deals = await tx.get(db().collection('deals').where('leadId', '==', id));
      const { code, commit } = await nextCode(tx, 'CUST');
      commit();
      const owner = { assignedTo: l.assignedTo, assignedToName: l.assignedToName };
      const name = l.companyName || l.fullName;
      const base = { archived: false, archivedAt: null, ...createdMeta(req.user) };
      tx.create(customerRef, {
        customerCode: code, name, email: l.email ?? null, phone: l.phone ?? null, website: null, address: null, industry: null, services: l.service ?? null, status: 'active', notes: l.notes ?? null,
        primaryContactId: contactRef.id, leadId: id, ...owner, searchTokens: searchTokens(name, code, l.email, l.phone), ...base,
      });
      tx.create(contactRef, {
        fullName: l.fullName, email: l.email ?? null, phone: l.phone ?? null, designation: null, notes: null, customerId: customerRef.id, customerName: name,
        ...owner, searchTokens: searchTokens(l.fullName, name, l.email, l.phone), ...base,
      });
      for (const deal of deals.docs) tx.update(deal.ref, { customerId: customerRef.id, relatedName: name, searchTokens: searchTokens(deal.data().title, name), ...updatedMeta(req.user) });
      tx.update(col().doc(id), { status: 'converted', customerId: customerRef.id, convertedAt: FieldValue.serverTimestamp(), ...updatedMeta(req.user) });
      audit(tx, req.user, { action: 'convert', entity: 'leads', entityId: id, summary: `Converted lead ${l.fullName} to customer ${name} (${code})` });
      return l;
    });
    await invalidateCrm(lead.assignedTo);
    return s.send({ customerId: customerRef.id, contactId: contactRef.id });
  });

  archiveRoutes(app, {
    collection: 'leads', label: 'Lead', perm: 'crm.access', nameOf: (l) => l.fullName,
    check: (user, l) => assertCrmAccess(user, l, 'Lead'), after: (l) => invalidateCrm(l.assignedTo),
  });
}
