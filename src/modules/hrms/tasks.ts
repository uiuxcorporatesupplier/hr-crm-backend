import type { FastifyInstance } from 'fastify';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { PRIORITIES, TASK_STATUS } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { can, employeeScope, ownEmployeeId } from '../../middleware/access.js';
import { invalidateHrms } from '../../utils/cache.js';
import { sendCsv } from '../../utils/csv.js';
import { badRequest, forbidden, notFound } from '../../utils/errors.js';
import { listForExport, listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import { audit, createdMeta, encode, getRecord, notify, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { searchTokens } from '../../utils/search.js';
import { archiveRoutes } from '../archive.js';

const fields: s.Props = {
  title: s.text(200), description: s.optText(4000), assigneeId: s.id, priority: s.oneOf(PRIORITIES),
  startDate: s.optDate, dueDate: s.date, status: s.oneOf(TASK_STATUS), remarks: s.optText(2000),
};
const item = s.obj({ ...s.META, ...s.ARCHIVE, ...s.asOutput(fields), assigneeName: s.out.s, completedAt: s.out.ns });
const col = () => db().collection('tasks');
const usersOf = async (employeeId: string) => (await db().collection('users').where('employeeId', '==', employeeId).get()).docs.map((d) => d.id);

function checkDates(t: DocumentData): void {
  if (t.startDate && t.dueDate && +new Date(t.startDate) > +new Date(t.dueDate)) throw badRequest('The due date must be on or after the start date.');
}

export async function taskRoutes(app: FastifyInstance): Promise<void> {
  // ?view=mine gives managers their own tasks; everyone else is always limited to their own.
  const listing = listQuerySchema('tasks', { view: s.oneOf(['mine', 'all']) });
  app.get('/', { config: { perm: 'hrms.self' }, schema: { querystring: listing, response: s.okList(item) } }, async (req) => {
    const { view, ...q } = req.query as ListQuery;
    const assigneeId = view === 'mine' ? ownEmployeeId(req.user) : employeeScope(req.user, 'tasks.manage', q.assigneeId);
    return s.sendList(await runList('tasks', q, assigneeId ? [['assigneeId', '==', assigneeId]] : []));
  });

  app.get('/export', { config: { perm: 'tasks.manage', export: true }, schema: { querystring: listQuerySchema('tasks') } }, async (req, reply) =>
    sendCsv(reply, 'tasks', [
      ['Title', (t) => t.title], ['Assigned to', (t) => t.assigneeName], ['Priority', (t) => t.priority], ['Status', (t) => t.status],
      ['Start date', (t) => t.startDate], ['Due date', (t) => t.dueDate], ['Completed at', (t) => t.completedAt], ['Remarks', (t) => t.remarks],
    ], await listForExport('tasks', req.query as ListQuery)));

  app.post('/', { config: { perm: 'tasks.manage' }, schema: { body: s.body(fields, ['title', 'assigneeId', 'dueDate']), response: s.okId } }, async (req) => {
    const b = req.body as DocumentData;
    checkDates(b);
    const employee = await getRecord('employees', b.assigneeId, 'Employee');
    if (employee.archived || employee.status !== 'active') throw badRequest('Tasks can only be assigned to active employees.');
    const recipients = (await usersOf(b.assigneeId)).filter((id) => id !== req.user.uid);
    const ref = col().doc();
    const status = b.status ?? 'pending';
    const batch = db().batch();
    batch.create(ref, {
      description: null, startDate: null, remarks: null, priority: 'medium', ...encode(b), status, assigneeName: employee.fullName,
      completedAt: status === 'completed' ? FieldValue.serverTimestamp() : null, searchTokens: searchTokens(b.title), archived: false, archivedAt: null, ...createdMeta(req.user),
    });
    audit(batch, req.user, { action: 'create', entity: 'tasks', entityId: ref.id, summary: `Assigned task "${b.title.trim()}" to ${employee.fullName}` });
    notify(batch, recipients, { title: 'New task assigned', body: b.title.trim(), link: '/hrms/tasks' });
    await batch.commit();
    await invalidateHrms();
    return s.send({ id: ref.id });
  });

  app.patch('/:id', { config: { perm: 'hrms.self' }, schema: { params: s.idParams, body: s.patch(fields), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = encode(req.body as object);
    if (!can(req.user, 'tasks.manage')) {
      const existing = await getRecord('tasks', id, 'Task');
      if (existing.assigneeId !== ownEmployeeId(req.user) || existing.archived) throw notFound('Task');
      if (Object.keys(input).some((k) => k !== 'status' && k !== 'remarks')) throw forbidden('You can only update the status and remarks of your tasks.');
    }
    const assignee = input.assigneeId ? await getRecord('employees', input.assigneeId, 'Employee') : null;
    const recipients = assignee ? (await usersOf(assignee.id)).filter((uid) => uid !== req.user.uid) : [];
    await db().runTransaction(async (tx) => {
      const current = await getRecord('tasks', id, 'Task', tx);
      checkDates({ ...current, ...(req.body as object) });
      const reassigned = assignee && assignee.id !== current.assigneeId;
      const statusChange = input.status && input.status !== current.status ? { completedAt: input.status === 'completed' ? FieldValue.serverTimestamp() : null } : {};
      tx.update(col().doc(id), { ...input, ...statusChange, ...(assignee ? { assigneeName: assignee.fullName } : {}), ...(input.title ? { searchTokens: searchTokens(input.title) } : {}), ...updatedMeta(req.user) });
      audit(tx, req.user, { action: 'update', entity: 'tasks', entityId: id, summary: `Updated task "${input.title ?? current.title}"`, fields: Object.keys(input) });
      if (reassigned) notify(tx, recipients, { title: 'New task assigned', body: input.title ?? current.title, link: '/hrms/tasks' });
    });
    await invalidateHrms();
    return s.send({ id });
  });

  archiveRoutes(app, { collection: 'tasks', label: 'Task', perm: 'tasks.manage', nameOf: (t) => `"${t.title}"`, after: invalidateHrms });
}
