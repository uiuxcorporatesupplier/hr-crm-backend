import type { FastifyInstance } from 'fastify';
import type { DocumentData } from 'firebase-admin/firestore';
import { db } from '../../config/firebase.js';
import { assertCrmAccess, crmScope } from '../../middleware/access.js';
import { sendCsv } from '../../utils/csv.js';
import { listForExport, listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import { audit, createdMeta, encode, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { searchTokens } from '../../utils/search.js';
import { archiveRoutes } from '../archive.js';
import { getOwned } from './shared.js';

const fields: s.Props = { fullName: s.text(120), email: s.optEmail, phone: s.optText(30), designation: s.optText(120), customerId: s.id, notes: s.optText(2000) };
const item = s.obj({ ...s.META, ...s.ARCHIVE, ...s.asOutput(fields), customerName: s.out.s, assignedTo: s.out.s, assignedToName: s.out.s });
const col = () => db().collection('contacts');
const tokens = (c: DocumentData) => searchTokens(c.fullName, c.customerName, c.email, c.phone);
/** A contact has no owner of its own: access follows the customer. */
const fromCustomer = (c: DocumentData) => ({ customerId: c.id, customerName: c.name, assignedTo: c.assignedTo, assignedToName: c.assignedToName });

export async function contactRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'crm.access' }, schema: { querystring: listQuerySchema('contacts'), response: s.okList(item) } },
    async (req) => s.sendList(await runList('contacts', req.query as ListQuery, crmScope(req.user))));

  app.get('/export', { config: { perm: 'crm.access', export: true }, schema: { querystring: listQuerySchema('contacts') } }, async (req, reply) =>
    sendCsv(reply, 'contacts', [
      ['Full name', (c) => c.fullName], ['Customer', (c) => c.customerName], ['Designation', (c) => c.designation], ['Email', (c) => c.email], ['Phone', (c) => c.phone], ['Notes', (c) => c.notes],
    ], await listForExport('contacts', req.query as ListQuery, crmScope(req.user))));

  app.post('/', { config: { perm: 'crm.access' }, schema: { body: s.body(fields, ['fullName', 'customerId']), response: s.okId } }, async (req) => {
    const b = req.body as DocumentData;
    const customer = await getOwned(req.user, 'customers', b.customerId, 'Customer');
    const data = { ...encode(b), ...fromCustomer(customer) } as DocumentData;
    const ref = col().doc();
    const batch = db().batch();
    batch.create(ref, { ...data, searchTokens: tokens(data), archived: false, archivedAt: null, ...createdMeta(req.user) });
    if (!customer.primaryContactId) batch.update(db().collection('customers').doc(customer.id), { primaryContactId: ref.id, ...updatedMeta(req.user) });
    audit(batch, req.user, { action: 'create', entity: 'contacts', entityId: ref.id, summary: `Added contact ${data.fullName} for ${customer.name}` });
    await batch.commit();
    return s.send({ id: ref.id });
  });

  app.get('/:id', { config: { perm: 'crm.access' }, schema: { params: s.idParams, response: s.ok(item) } },
    async (req) => s.send(await getOwned(req.user, 'contacts', (req.params as { id: string }).id, 'Contact')));

  app.patch('/:id', { config: { perm: 'crm.access' }, schema: { params: s.idParams, body: s.patch(fields), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = encode(req.body as object);
    const current = await getOwned(req.user, 'contacts', id, 'Contact');
    const moved = input.customerId && input.customerId !== current.customerId;
    const customer = moved ? await getOwned(req.user, 'customers', input.customerId, 'Customer') : null;
    const data = { ...input, ...(customer ? fromCustomer(customer) : {}) };
    const batch = db().batch();
    batch.update(col().doc(id), { ...data, searchTokens: tokens({ ...current, ...data }), ...updatedMeta(req.user) });
    if (moved) {
      const previous = db().collection('customers').doc(current.customerId);
      if ((await previous.get()).data()?.primaryContactId === id) batch.update(previous, { primaryContactId: null, ...updatedMeta(req.user) });
    }
    audit(batch, req.user, { action: 'update', entity: 'contacts', entityId: id, summary: `Updated contact ${input.fullName ?? current.fullName}`, fields: Object.keys(input) });
    await batch.commit();
    return s.send({ id });
  });

  archiveRoutes(app, { collection: 'contacts', label: 'Contact', perm: 'crm.access', nameOf: (c) => c.fullName, check: (user, c) => assertCrmAccess(user, c, 'Contact') });
}
