import type { FastifyInstance } from 'fastify';
import { FieldValue, type DocumentData, type Transaction } from 'firebase-admin/firestore';
import { LEAVE_TYPES } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { can, employeeScope, ownEmployeeId } from '../../middleware/access.js';
import type { CompanySettings } from '../../types/index.js';
import { invalidateHrms } from '../../utils/cache.js';
import { dateIn, dateToTs, monthBounds } from '../../utils/dates.js';
import { badRequest, conflict, forbidden } from '../../utils/errors.js';
import { listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import { audit, createdMeta, encode, getRecord, notify, toRecord, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { getSettings } from '../settings/service.js';
import { approvedLeaves, countWorkingDays } from './attendance.service.js';

type LeaveType = (typeof LEAVE_TYPES)[number];
type Counts = Partial<Record<LeaveType, number>>;

const leave = s.obj({
  ...s.META, employeeId: s.out.s, employeeName: s.out.s, type: s.out.s, startDate: s.out.s, endDate: s.out.s, days: s.out.n, reason: s.out.ns,
  status: s.out.s, remarks: s.out.ns, decidedBy: s.out.ns, decidedByName: s.out.ns, decidedAt: s.out.ns,
});
const balanceItem = s.obj({ type: s.out.s, allowance: s.out.nn, used: s.out.n, pending: s.out.n, available: s.out.nn });

const col = () => db().collection('leaves');
const balanceRef = (employeeId: string, year: string) => db().collection('leaveBalances').doc(`${employeeId}_${year}`);

/** Allowance is configured by the owner; the balance document only tracks days used and days awaiting a decision. */
function balances(data: DocumentData | undefined, settings: CompanySettings) {
  return LEAVE_TYPES.map((type) => {
    const allowance = type === 'unpaid' ? null : settings.leaveAllowances[type];
    const used = data?.used?.[type] ?? 0, pending = data?.pending?.[type] ?? 0;
    return { type, allowance, used, pending, available: allowance === null ? null : allowance - used - pending };
  });
}

function moveBalance(tx: Transaction, record: { employeeId: string; type: LeaveType; startDate: string }, change: { used?: number; pending?: number }): void {
  const year = record.startDate.slice(0, 4);
  const inc = (n?: number): Counts | undefined => (n ? ({ [record.type]: FieldValue.increment(n) } as never) : undefined);
  tx.set(balanceRef(record.employeeId, year), { employeeId: record.employeeId, year: Number(year), updatedAt: FieldValue.serverTimestamp(), used: inc(change.used), pending: inc(change.pending) }, { merge: true });
}

const employeeUsers = async (employeeId: string) => (await db().collection('users').where('employeeId', '==', employeeId).get()).docs.map((d) => d.id);
const approvers = async () => (await db().collection('users').where('roles', 'array-contains-any', ['ADMIN', 'HR', 'owner', 'hr_admin']).get()).docs.filter((d) => d.data().active).map((d) => d.id);

export async function leaveRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'hrms.self' }, schema: { querystring: listQuerySchema('leaves'), response: s.okList(leave) } }, async (req) => {
    const q = req.query as ListQuery;
    const employeeId = employeeScope(req.user, 'leaves.manage', q.employeeId);
    return s.sendList(await runList('leaves', q, employeeId ? [['employeeId', '==', employeeId]] : []));
  });

  app.get('/balance', {
    config: { perm: 'hrms.self' },
    schema: { querystring: s.query({ employeeId: s.id, year: { type: 'string', pattern: '^20\\d{2}$' } }), response: s.ok(s.obj({ employeeId: s.out.s, year: s.out.s, balances: s.arr(balanceItem) })) },
  }, async (req) => {
    const q = req.query as { employeeId?: string; year?: string };
    const settings = await getSettings();
    const employeeId = employeeScope(req.user, 'leaves.manage', q.employeeId) ?? ownEmployeeId(req.user);
    const year = q.year ?? dateIn(settings.timezone).slice(0, 4);
    return s.send({ employeeId, year, balances: balances((await balanceRef(employeeId, year).get()).data(), settings) });
  });

  app.get('/calendar', { config: { perm: 'hrms.self' }, schema: { querystring: s.query({ month: s.month }, ['month']), response: s.ok(s.arr(leave)) } }, async (req) => {
    const { start, end } = monthBounds((req.query as { month: string }).month);
    const employeeId = employeeScope(req.user, 'leaves.manage');
    return s.send((await approvedLeaves(start, end, employeeId)).map((l) => (can(req.user, 'leaves.manage') || l.employeeId === employeeId ? l : { ...l, reason: null })));
  });

  app.post('/', {
    config: { perm: 'hrms.self' },
    schema: { body: s.body({ employeeId: s.id, type: s.oneOf(LEAVE_TYPES), startDate: s.date, endDate: s.date, reason: s.text(1000) }, ['type', 'startDate', 'endDate', 'reason']), response: s.okId },
  }, async (req) => {
    const b = req.body as { employeeId?: string; type: LeaveType; startDate: string; endDate: string; reason: string };
    const employeeId = b.employeeId && can(req.user, 'leaves.manage') ? b.employeeId : ownEmployeeId(req.user);
    if (b.employeeId && b.employeeId !== employeeId) throw forbidden();
    if (b.endDate < b.startDate) throw badRequest('The end date must be on or after the start date.');
    if (b.startDate.slice(0, 4) !== b.endDate.slice(0, 4)) throw badRequest('Leave across two years must be split into one request per year.');
    const [employee, settings] = await Promise.all([getRecord('employees', employeeId, 'Employee'), getSettings()]);
    if (employee.archived || employee.status !== 'active') throw conflict('This employee is not active.');
    if (b.startDate < employee.joiningDate) throw badRequest('Leave cannot start before the joining date.');
    const days = await countWorkingDays(b.startDate, b.endDate, settings);
    if (!days) throw badRequest('The selected dates contain no working days.');

    const ref = col().doc();
    const managers = await approvers();
    await db().runTransaction(async (tx) => {
      // Every request writes the balance document, so two overlapping requests sent together cannot both succeed.
      const balance = (await tx.get(balanceRef(employeeId, b.startDate.slice(0, 4)))).data();
      const existing = await tx.get(col().where('employeeId', '==', employeeId).where('status', 'in', ['pending', 'approved']).where('endDate', '>=', dateToTs(b.startDate)));
      if (existing.docs.map(toRecord).some((l) => l.startDate <= b.endDate)) throw conflict('These dates overlap an existing leave request.');
      const available = balances(balance, settings).find((x) => x.type === b.type)!.available;
      if (available !== null && days > available) throw conflict(`Only ${Math.max(0, available)} day(s) of this leave type are available; this request needs ${days}.`);
      tx.create(ref, {
        ...encode({ type: b.type, startDate: b.startDate, endDate: b.endDate, reason: b.reason }), employeeId, employeeName: employee.fullName, days,
        status: 'pending', remarks: null, decidedBy: null, decidedByName: null, decidedAt: null, ...createdMeta(req.user),
      });
      moveBalance(tx, { employeeId, type: b.type, startDate: b.startDate }, { pending: days });
      notify(tx, managers.filter((id) => id !== req.user.uid), { title: 'New leave request', body: `${employee.fullName} requested ${days} day(s) from ${b.startDate}.`, link: '/hrms/leaves' });
    });
    await invalidateHrms();
    return s.send({ id: ref.id });
  });

  app.post('/:id/decision', {
    config: { perm: 'leaves.manage' },
    schema: { params: s.idParams, body: s.body({ decision: s.oneOf(['approved', 'rejected']), remarks: s.optText(500) }, ['decision']), response: s.okId },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const { decision, remarks } = req.body as { decision: 'approved' | 'rejected'; remarks?: string | null };
    const recipients = await employeeUsers((await getRecord('leaves', id, 'Leave request')).employeeId);
    await db().runTransaction(async (tx) => {
      const record = (await getRecord('leaves', id, 'Leave request', tx)) as never as DocumentData & { employeeId: string; type: LeaveType; startDate: string };
      if (record.status !== 'pending') throw conflict(`This request is already ${record.status}.`);
      if (record.employeeId === req.user.employeeId && !req.user.roles.includes('ADMIN')) throw forbidden('You cannot decide your own leave request.');
      tx.update(col().doc(id), { status: decision, remarks: remarks?.trim() || null, decidedBy: req.user.uid, decidedByName: req.user.displayName, decidedAt: FieldValue.serverTimestamp(), ...updatedMeta(req.user) });
      moveBalance(tx, record, { pending: -record.days, used: decision === 'approved' ? record.days : undefined });
      audit(tx, req.user, { action: `leave_${decision}`, entity: 'leaves', entityId: id, summary: `Leave of ${record.employeeName} from ${record.startDate} to ${record.endDate} ${decision}` });
      notify(tx, recipients, { title: `Leave ${decision}`, body: `Your leave from ${record.startDate} to ${record.endDate} was ${decision}.`, link: '/hrms/leaves' });
    });
    await invalidateHrms();
    return s.send({ id });
  });

  // Employees may withdraw a pending request; only HR may cancel an approved one.
  app.post('/:id/cancel', { config: { perm: 'hrms.self' }, schema: { params: s.idParams, response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    await db().runTransaction(async (tx) => {
      const record = (await getRecord('leaves', id, 'Leave request', tx)) as never as DocumentData & { employeeId: string; type: LeaveType; startDate: string };
      employeeScope(req.user, 'leaves.manage', record.employeeId);
      if (record.status === 'approved' && !can(req.user, 'leaves.manage')) throw forbidden('Ask HR to cancel leave that is already approved.');
      if (record.status !== 'pending' && record.status !== 'approved') throw conflict(`This request is already ${record.status}.`);
      tx.update(col().doc(id), { status: 'cancelled', ...updatedMeta(req.user) });
      moveBalance(tx, record, record.status === 'approved' ? { used: -record.days } : { pending: -record.days });
      audit(tx, req.user, { action: 'leave_cancelled', entity: 'leaves', entityId: id, summary: `Leave of ${record.employeeName} from ${record.startDate} to ${record.endDate} cancelled` });
    });
    await invalidateHrms();
    return s.send({ id });
  });
}
