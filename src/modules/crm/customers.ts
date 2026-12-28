import type { FastifyInstance } from 'fastify';
import type { DocumentData } from 'firebase-admin/firestore';
import { CUSTOMER_STATUS, OPEN_STAGES } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { assertCrmAccess, crmScope } from '../../middleware/access.js';
import { invalidateCrm } from '../../utils/cache.js';
import { sendCsv } from '../../utils/csv.js';
import { badRequest, conflict } from '../../utils/errors.js';
import { listForExport, listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import { audit, createdMeta, encode, getRecord, nextCode, notify, propagate, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { searchTokens } from '../../utils/search.js';
import { archiveRoutes } from '../archive.js';
import { getOwned, resolveAssignee } from './shared.js';

const fields: s.Props = {
  name: s.text(160), email: s.optEmail, phone: s.optText(30), website: s.optText(200), address: s.optText(500), industry: s.optText(120), services: s.optText(500),
  assignedTo: s.id, status: s.oneOf(CUSTOMER_STATUS), notes: s.optText(4000), primaryContactId: s.optId,
};
const props: s.Props = { ...s.META, ...s.ARCHIVE, ...s.asOutput(fields), customerCode: s.out.s, assignedToName: s.out.s, leadId: s.out.ns };
const item = s.obj(props);
const detail = s.obj({ ...props, primaryContactName: s.out.ns });
const col = () => db().collection('customers');
const tokens = (c: DocumentData) => searchTokens(c.name, c.customerCode, c.email, c.phone);

export async function customerRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'crm.access' }, schema: { querystring: listQuerySchema('customers'), response: s.okList(item) } },
    async (req) => s.sendList(await runList('customers', req.query as ListQuery, crmScope(req.user))));

  app.get('/export', { config: { perm: 'crm.access', export: true }, schema: { querystring: listQuerySchema('customers') } }, async (req, reply) =>
    sendCsv(reply, 'customers', [
      ['Customer ID', (c) => c.customerCode], ['Name', (c) => c.name], ['Email', (c) => c.email], ['Phone', (c) => c.phone], ['Website', (c) => c.website], ['Address', (c) => c.address],
      ['Industry', (c) => c.industry], ['Services', (c) => c.services], ['Assigned to', (c) => c.assignedToName], ['Status', (c) => c.status], ['Created at', (c) => c.createdAt], ['Notes', (c) => c.notes],
    ], await listForExport('customers', req.query as ListQuery, crmScope(req.user))));

  app.post('/', { config: { perm: 'crm.access' }, schema: { body: s.body(fields, ['name']), response: s.okId } }, async (req) => {
    const b = req.body as DocumentData;
    if (b.primaryContactId) throw badRequest('Add the customer first, then choose a primary contact.');
    const assignee = await resolveAssignee(req.user, b.assignedTo);
    const ref = col().doc();
    await db().runTransaction(async (tx) => {
      const { code, commit } = await nextCode(tx, 'CUST');
      commit();
      const data: DocumentData = { status: 'active', primaryContactId: null, ...encode(b), ...assignee, customerCode: code };
      tx.create(ref, { ...data, leadId: null, searchTokens: tokens(data), archived: false, archivedAt: null, ...createdMeta(req.user) });
      audit(tx, req.user, { action: 'create', entity: 'customers', entityId: ref.id, summary: `Added customer ${data.name} (${code})` });
      if (assignee.assignedTo !== req.user.uid) notify(tx, [assignee.assignedTo], { title: 'New customer assigned', body: data.name, link: `/crm/customers/${ref.id}` });
    });
    await invalidateCrm(assignee.assignedTo);
    return s.send({ id: ref.id });
  });

  app.get('/:id', { config: { perm: 'crm.access' }, schema: { params: s.idParams, response: s.ok(detail) } }, async (req) => {
    const customer = await getOwned(req.user, 'customers', (req.params as { id: string }).id, 'Customer');
    if (customer.primaryContactId) customer.primaryContactName = (await db().collection('contacts').doc(customer.primaryContactId).get()).data()?.fullName ?? null;
    return s.send(customer);
  });

  app.patch('/:id', { config: { perm: 'crm.access' }, schema: { params: s.idParams, body: s.patch(fields), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = encode(req.body as object);
    const assignee = input.assignedTo ? await resolveAssignee(req.user, input.assignedTo) : null;
    if (input.primaryContactId && (await getRecord('contacts', input.primaryContactId, 'Contact')).customerId !== id) throw badRequest('The primary contact must belong to this customer.');
    const before = await db().runTransaction(async (tx) => {
      const current = await getRecord('customers', id, 'Customer', tx);
      assertCrmAccess(req.user, current, 'Customer');
      const merged = { ...current, ...input };
      tx.update(col().doc(id), { ...input, ...assignee, searchTokens: tokens(merged), ...updatedMeta(req.user) });
      audit(tx, req.user, { action: 'update', entity: 'customers', entityId: id, summary: `Updated customer ${merged.name}`, fields: Object.keys(input) });
      if (assignee && assignee.assignedTo !== current.assignedTo && assignee.assignedTo !== req.user.uid) notify(tx, [assignee.assignedTo], { title: 'Customer assigned to you', body: merged.name, link: `/crm/customers/${id}` });
      return current;
    });
    const renamed = input.name && input.name !== before.name;
    const reassigned = assignee && assignee.assignedTo !== before.assignedTo;
    // Contacts follow their customer: same display name and same owner.
    if (renamed || reassigned) await propagate('contacts', 'customerId', id, { ...(renamed ? { customerName: input.name } : {}), ...(reassigned ? assignee : {}) });
    if (renamed) await Promise.all([propagate('deals', 'customerId', id, { relatedName: input.name }), propagate('activities', 'relatedId', id, { relatedName: input.name })]);
    await invalidateCrm(before.assignedTo, assignee?.assignedTo);
    return s.send({ id });
  });

  archiveRoutes(app, {
    collection: 'customers', label: 'Customer', perm: 'crm.access', nameOf: (c) => c.name,
    check: async (user, c, archiving) => {
      assertCrmAccess(user, c, 'Customer');
      if (!archiving) return;
      const open = await db().collection('deals').where('customerId', '==', c.id).where('archived', '==', false).where('stage', 'in', [...OPEN_STAGES]).limit(1).get();
      if (!open.empty) throw conflict('Close or archive this customer\'s open deals first.');
    },
    after: (c) => invalidateCrm(c.assignedTo),
  });
}
