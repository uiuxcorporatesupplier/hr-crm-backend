import type { FastifyInstance } from 'fastify';
import { FieldValue, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { ACTIVITY_STATUS, ACTIVITY_TYPES } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { assertCrmAccess, can, crmScope } from '../../middleware/access.js';
import { invalidateCrm } from '../../utils/cache.js';
import { sendCsv } from '../../utils/csv.js';
import { addDays, dateIn, zonedToInstant } from '../../utils/dates.js';
import { badRequest } from '../../utils/errors.js';
import { listForExport, listQuerySchema, runList, type ListQuery, type Where } from '../../utils/lists.js';
import { audit, createdMeta, encode, getRecord, notify, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { archiveRoutes } from '../archive.js';
import { getSettings } from '../settings/service.js';
import { getOwned, resolveAssignee } from './shared.js';

const VIEWS = ['today', 'upcoming', 'overdue', 'completed'] as const;
const fields: s.Props = {
  title: s.text(200), type: s.oneOf(ACTIVITY_TYPES), relatedType: s.oneOf(['lead', 'customer']), relatedId: s.id, assignedTo: s.id,
  dueAt: { type: 'string', format: 'date-time' }, status: s.oneOf(ACTIVITY_STATUS), notes: s.optText(4000),
};
const { relatedType: _t, relatedId: _i, ...editable } = fields;
const item = s.obj({ ...s.META, ...s.ARCHIVE, ...s.asOutput(fields), relatedName: s.out.s, assignedToName: s.out.s, completedAt: s.out.ns });
const col = () => db().collection('activities');

/** "Today" follows the company timezone. */
export async function viewWhere(view: (typeof VIEWS)[number]): Promise<Where[]> {
  if (view === 'completed') return [['status', '==', 'completed']];
  const { timezone } = await getSettings();
  const today = dateIn(timezone);
  const start = Timestamp.fromDate(zonedToInstant(today, '00:00', timezone)), end = Timestamp.fromDate(zonedToInstant(addDays(today, 1), '00:00', timezone));
  const pending: Where = ['status', '==', 'pending'];
  if (view === 'overdue') return [pending, ['dueAt', '<', Timestamp.now()]];
  if (view === 'today') return [pending, ['dueAt', '>=', start], ['dueAt', '<', end]];
  return [pending, ['dueAt', '>=', Timestamp.now()]];
}

export async function activityRoutes(app: FastifyInstance): Promise<void> {
  const listing = listQuerySchema('activities', { view: s.oneOf(VIEWS) });
  const scopeOf = async (user: Parameters<typeof crmScope>[0], q: ListQuery): Promise<Where[]> => {
    const scope = crmScope(user);
    if (q.view) scope.push(...await viewWhere(q.view as (typeof VIEWS)[number]));
    if (q.relatedId) {
      // A customer's timeline includes what was recorded while it was still a lead.
      const customer = (await db().collection('customers').doc(q.relatedId).get()).data();
      scope.push(['relatedId', 'in', [q.relatedId, ...(customer?.leadId ? [customer.leadId] : [])]]);
    }
    return scope;
  };

  app.get('/', { config: { perm: 'crm.access' }, schema: { querystring: listing, response: s.okList(item) } }, async (req) => {
    const { view, ...q } = req.query as ListQuery;
    return s.sendList(await runList('activities', q, await scopeOf(req.user, { ...q, view })));
  });

  app.get('/export', { config: { perm: 'crm.access', export: true }, schema: { querystring: listing } }, async (req, reply) => {
    const { view, ...q } = req.query as ListQuery;
    return sendCsv(reply, 'activities', [
      ['Title', (a) => a.title], ['Type', (a) => a.type], ['Related to', (a) => a.relatedName], ['Assigned to', (a) => a.assignedToName], ['Due at', (a) => a.dueAt],
      ['Status', (a) => a.status], ['Completed at', (a) => a.completedAt], ['Notes', (a) => a.notes],
    ], await listForExport('activities', q, await scopeOf(req.user, { ...q, view })));
  });

  app.post('/', { config: { perm: 'crm.access' }, schema: { body: s.body(fields, ['title', 'type', 'relatedType', 'relatedId']), response: s.okId } }, async (req) => {
    const b = req.body as DocumentData;
    const status = b.status ?? (b.type === 'note' ? 'completed' : 'pending');
    if (status === 'pending' && !b.dueAt) throw badRequest('Choose when this activity is due.');
    const related = b.relatedType === 'lead' ? await getOwned(req.user, 'leads', b.relatedId, 'Lead') : await getOwned(req.user, 'customers', b.relatedId, 'Customer');
    const assignee = await resolveAssignee(req.user, b.assignedTo);
    const ref = col().doc();
    const batch = db().batch();
    batch.create(ref, {
      notes: null, ...encode(b), dueAt: b.dueAt ? Timestamp.fromDate(new Date(b.dueAt)) : Timestamp.now(), status, ...assignee, relatedName: related.name ?? related.fullName,
      completedAt: status === 'completed' ? FieldValue.serverTimestamp() : null, archived: false, archivedAt: null, ...createdMeta(req.user),
    });
    audit(batch, req.user, { action: 'create', entity: 'activities', entityId: ref.id, summary: `Recorded activity "${b.title.trim()}" for ${related.name ?? related.fullName}` });
    if (assignee.assignedTo !== req.user.uid) notify(batch, [assignee.assignedTo], { title: 'New follow-up assigned', body: b.title.trim(), link: '/crm/activities' });
    await batch.commit();
    await invalidateCrm(assignee.assignedTo);
    return s.send({ id: ref.id });
  });

  app.patch('/:id', { config: { perm: 'crm.access' }, schema: { params: s.idParams, body: s.patch(editable), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = encode(req.body as object);
    const assignee = input.assignedTo ? await resolveAssignee(req.user, input.assignedTo) : null;
    const before = await db().runTransaction(async (tx) => {
      const current = await getRecord('activities', id, 'Activity', tx);
      assertCrmAccess(req.user, current, 'Activity');
      const statusChange = input.status && input.status !== current.status ? { completedAt: input.status === 'completed' ? FieldValue.serverTimestamp() : null } : {};
      tx.update(col().doc(id), { ...input, ...assignee, ...statusChange, ...updatedMeta(req.user) });
      audit(tx, req.user, { action: 'update', entity: 'activities', entityId: id, summary: `Updated activity "${input.title ?? current.title}"`, fields: Object.keys(input) });
      if (assignee && assignee.assignedTo !== current.assignedTo && assignee.assignedTo !== req.user.uid) notify(tx, [assignee.assignedTo], { title: 'Follow-up assigned to you', body: input.title ?? current.title, link: '/crm/activities' });
      return current;
    });
    await invalidateCrm(before.assignedTo, assignee?.assignedTo);
    return s.send({ id });
  });

  archiveRoutes(app, {
    collection: 'activities', label: 'Activity', perm: 'crm.access', nameOf: (a) => `"${a.title}"`,
    check: (user, a) => assertCrmAccess(user, a, 'Activity'), after: (a) => invalidateCrm(a.assignedTo),
  });

  // People a manager can assign CRM records to. Everyone else only gets themselves.
  app.get('/assignees', { config: { perm: 'crm.access' }, schema: { response: s.ok(s.arr(s.obj({ id: s.out.s, name: s.out.s }))) } }, async (req) => {
    if (!can(req.user, 'crm.all')) return s.send([{ id: req.user.uid, name: req.user.displayName }]);
    const snap = await db().collection('users').where('roles', 'array-contains-any', ['ADMIN', 'MANAGER', 'owner', 'sales_manager', 'sales_exec']).get();
    return s.send(snap.docs.filter((d) => d.data().active).map((d) => ({ id: d.id, name: d.data().displayName as string })).sort((a, b) => a.name.localeCompare(b.name)));
  });
}
