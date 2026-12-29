import type { FastifyInstance } from 'fastify';
import { Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { ATTENDANCE_STATUS } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { employeeScope, ownEmployeeId } from '../../middleware/access.js';
import { invalidateHrms } from '../../utils/cache.js';
import { sendCsv } from '../../utils/csv.js';
import { addDays, dateIn, dateToTs, monthBounds, timeIn, zonedToInstant } from '../../utils/dates.js';
import { badRequest, conflict } from '../../utils/errors.js';
import { listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import { audit, createdMeta, getRecord, toRecord, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { getSettings } from '../settings/service.js';
import { attendanceImportRoutes } from './attendance-import.js';
import { activeEmployees, attendanceId, daysFor, lateness, loadContext, now, resolveDay, summarize, workResult, type Day } from './attendance.service.js';

const MAX_SHIFT_MS = 16 * 3_600_000;
const dayProps: s.Props = { date: s.out.s, status: s.out.s, checkInAt: s.out.ns, checkOutAt: s.out.ns, workedMinutes: s.out.nn, late: s.out.b, lateMinutes: s.out.n, note: s.out.ns, source: s.out.ns };
const summaryProps: s.Props = { present: s.out.n, halfDay: s.out.n, absent: s.out.n, leave: s.out.n, holiday: s.out.n, late: s.out.n, workedMinutes: s.out.n };
const record = s.obj({ ...s.META, ...dayProps, employeeId: s.out.s, employeeName: s.out.s, correctionReason: s.out.ns });
const today = s.ok(s.obj({ date: s.out.s, day: s.obj(dayProps), canCheckIn: s.out.b, canCheckOut: s.out.b, officeStart: s.out.s, officeEnd: s.out.s }));

const col = () => db().collection('attendance');

async function activeOwnEmployee(employeeId: string): Promise<DocumentData & { id: string; joiningDate: string }> {
  const employee = await getRecord('employees', employeeId, 'Employee');
  if (employee.archived || employee.status !== 'active') throw conflict('Your employee profile is not active.');
  return employee as never;
}

/** Today's open record, or yesterday's when a shift runs past midnight. */
async function openRecordRef(employeeId: string, date: string) {
  for (const d of [date, addDays(date, -1)]) {
    const snap = await col().doc(attendanceId(employeeId, d)).get();
    const data = snap.data();
    if (data?.checkInAt && !data.checkOutAt && Date.now() - data.checkInAt.toMillis() < MAX_SHIFT_MS) return snap.ref;
    if (d === date && data?.checkOutAt) return null;
  }
  return null;
}

export async function attendanceRoutes(app: FastifyInstance): Promise<void> {
  await attendanceImportRoutes(app);
  const loadToday = async (employeeId: string) => {
    const settings = await getSettings();
    const date = dateIn(settings.timezone);
    const [employee, context, open] = await Promise.all([activeOwnEmployee(employeeId), loadContext(date, date, settings, date, employeeId), openRecordRef(employeeId, date)]);
    const day = resolveDay(employee, date, context);
    return s.send({ date, day, canCheckIn: !context.records.size && !open, canCheckOut: Boolean(open), officeStart: settings.officeStart, officeEnd: settings.officeEnd });
  };

  app.get('/today', { config: { perm: 'hrms.self' }, schema: { response: today } }, async (req) => loadToday(ownEmployeeId(req.user)));

  app.post('/check-in', { config: { perm: 'hrms.self' }, schema: { response: today } }, async (req) => {
    const employeeId = ownEmployeeId(req.user);
    const [employee, settings] = await Promise.all([activeOwnEmployee(employeeId), getSettings()]);
    const at = now();
    const date = dateIn(settings.timezone, at.toDate());
    // The document id is employee + date, so a second check-in can never create a second record.
    await db().runTransaction(async (tx) => {
      const ref = col().doc(attendanceId(employeeId, date));
      const existing = (await tx.get(ref)).data();
      if (existing) throw conflict(existing.checkInAt ? 'You have already checked in today.' : 'Attendance for today was already recorded by HR.');
      tx.create(ref, {
        employeeId, employeeName: employee.fullName, date: dateToTs(date), checkInAt: at, checkOutAt: null, workedMinutes: null,
        status: 'present', ...lateness(at.toDate(), settings), source: 'self', correctionReason: null, ...createdMeta(req.user),
      });
    });
    await invalidateHrms();
    return loadToday(employeeId);
  });

  app.post('/check-out', { config: { perm: 'hrms.self' }, schema: { response: today } }, async (req) => {
    const employeeId = ownEmployeeId(req.user);
    const settings = await getSettings();
    const at = now();
    const ref = await openRecordRef(employeeId, dateIn(settings.timezone, at.toDate()));
    if (!ref) throw conflict('There is no open check-in to check out from.');
    await db().runTransaction(async (tx) => {
      const data = (await tx.get(ref)).data();
      if (!data?.checkInAt || data.checkOutAt) throw conflict('You have already checked out.');
      tx.update(ref, { checkOutAt: at, ...workResult(data.checkInAt.toDate(), at.toDate(), settings), ...updatedMeta(req.user) });
    });
    await invalidateHrms();
    return loadToday(employeeId);
  });

  app.get('/', { config: { perm: 'hrms.self' }, schema: { querystring: listQuerySchema('attendance'), response: s.okList(record) } }, async (req) => {
    const q = req.query as ListQuery;
    const employeeId = employeeScope(req.user, 'attendance.manage', q.employeeId);
    return s.sendList(await runList('attendance', q, employeeId ? [['employeeId', '==', employeeId]] : []));
  });

  app.get('/daily', {
    config: { perm: 'attendance.manage' },
    schema: { querystring: s.query({ date: s.date }), response: s.ok(s.obj({ date: s.out.s, summary: s.obj(summaryProps), rows: s.arr(s.obj({ ...dayProps, employeeId: s.out.s, employeeName: s.out.s, employeeCode: s.out.s, departmentId: s.out.ns })) })) },
  }, async (req) => {
    const settings = await getSettings();
    const current = dateIn(settings.timezone);
    const date = (req.query as { date?: string }).date ?? current;
    const [employees, context] = await Promise.all([activeEmployees(), loadContext(date, date, settings, current)]);
    const rows = employees.map((e) => ({ employeeId: e.id, employeeName: e.fullName, employeeCode: e.employeeCode, departmentId: e.departmentId, ...resolveDay(e, date, context) }));
    return s.send({ date, summary: summarize(rows), rows });
  });

  app.get('/monthly', {
    config: { perm: 'hrms.self' },
    schema: { querystring: s.query({ month: s.month, employeeId: s.id }, ['month']), response: s.ok(s.obj({ month: s.out.s, summary: s.obj(summaryProps), days: s.arr(s.obj(dayProps)) })) },
  }, async (req) => {
    const { month, employeeId: requested } = req.query as { month: string; employeeId?: string };
    const employeeId = employeeScope(req.user, 'attendance.manage', requested) ?? ownEmployeeId(req.user);
    const { start, end } = monthBounds(month);
    const settings = await getSettings();
    const [employee, context] = await Promise.all([getRecord('employees', employeeId, 'Employee'), loadContext(start, end, settings, dateIn(settings.timezone), employeeId)]);
    const days = daysFor(employee as never, start, end, context);
    return s.send({ month, summary: summarize(days), days });
  });

  const monthReport = async (month: string) => {
    const { start, end } = monthBounds(month);
    const settings = await getSettings();
    const [employees, context] = await Promise.all([activeEmployees(), loadContext(start, end, settings, dateIn(settings.timezone))]);
    return { settings, rows: employees.map((e) => ({ employee: e, days: daysFor(e, start, end, context) })) };
  };

  app.get('/monthly-summary', {
    config: { perm: 'attendance.manage' },
    schema: { querystring: s.query({ month: s.month }, ['month']), response: s.ok(s.arr(s.obj({ employeeId: s.out.s, employeeName: s.out.s, employeeCode: s.out.s, departmentId: s.out.ns, days: s.arr(s.obj(dayProps)), ...summaryProps }))) },
  }, async (req) => {
    const { rows } = await monthReport((req.query as { month: string }).month);
    return s.send(rows.map(({ employee: e, days }) => ({ employeeId: e.id, employeeName: e.fullName, employeeCode: e.employeeCode, departmentId: e.departmentId, days, ...summarize(days) })));
  });

  app.get('/export', { config: { perm: 'attendance.manage', export: true }, schema: { querystring: s.query({ month: s.month }, ['month']) } }, async (req, reply) => {
    const { month } = req.query as { month: string };
    const { settings, rows } = await monthReport(month);
    const local = (iso: string | null) => (iso ? timeIn(settings.timezone, new Date(iso)) : '');
    const flat = rows.flatMap(({ employee, days }) => days.filter((d) => d.status !== 'upcoming' && d.status !== 'not_joined').map((d) => ({ ...d, employee })));
    return sendCsv<Day & { employee: DocumentData }>(reply, `attendance-${month}`, [
      ['Date', (r) => r.date], ['Employee ID', (r) => r.employee.employeeCode], ['Employee', (r) => r.employee.fullName], ['Status', (r) => r.status],
      ['Check in', (r) => local(r.checkInAt)], ['Check out', (r) => local(r.checkOutAt)], ['Hours', (r) => (r.workedMinutes === null ? '' : Number((r.workedMinutes / 60).toFixed(2)))],
      ['Late', (r) => (r.late ? 'Yes' : 'No')], ['Late minutes', (r) => r.lateMinutes], ['Note', (r) => r.note],
    ], flat);
  });

  app.put('/correction', {
    config: { perm: 'attendance.manage' },
    schema: {
      body: s.body({ employeeId: s.id, date: s.date, status: s.oneOf(ATTENDANCE_STATUS), checkIn: s.optTime, checkOut: s.optTime, reason: s.text(500) }, ['employeeId', 'date', 'status', 'reason']),
      response: s.ok(record),
    },
  }, async (req) => {
    const b = req.body as { employeeId: string; date: string; status: string; checkIn?: string | null; checkOut?: string | null; reason: string };
    const [employee, settings] = await Promise.all([getRecord('employees', b.employeeId, 'Employee'), getSettings()]);
    if (b.date > dateIn(settings.timezone)) throw badRequest('Attendance cannot be corrected for a future date.');
    if (b.date < employee.joiningDate) throw badRequest('This date is before the employee joined.');
    const worked = b.status === 'present' || b.status === 'half_day';
    if (worked && !b.checkIn) throw badRequest('Enter a check-in time for a present or half-day record.');
    if (b.checkOut && !b.checkIn) throw badRequest('A check-out needs a check-in time.');
    const checkIn = worked && b.checkIn ? zonedToInstant(b.date, b.checkIn, settings.timezone) : null;
    // A check-out earlier than the check-in means the shift ended after midnight.
    const checkOut = checkIn && b.checkOut ? zonedToInstant(b.checkOut < b.checkIn! ? addDays(b.date, 1) : b.date, b.checkOut, settings.timezone) : null;
    if (checkOut && checkIn && checkOut.getTime() === checkIn.getTime()) throw badRequest('Check-out must be after check-in.');
    if (checkOut && checkIn && checkOut.getTime() - checkIn.getTime() > MAX_SHIFT_MS) throw badRequest('Check-out must be within 16 hours of check-in.');
    if ((checkOut ?? checkIn ?? new Date(0)).getTime() > Date.now()) throw badRequest('Attendance times cannot be in the future.');

    const ref = col().doc(attendanceId(b.employeeId, b.date));
    await db().runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      const data = {
        employeeId: b.employeeId, employeeName: employee.fullName, date: dateToTs(b.date), status: b.status, source: 'manual', correctionReason: b.reason.trim(),
        checkInAt: checkIn && Timestamp.fromDate(checkIn), checkOutAt: checkOut && Timestamp.fromDate(checkOut),
        workedMinutes: checkIn && checkOut ? workResult(checkIn, checkOut, settings).workedMinutes : null,
        ...(checkIn ? lateness(checkIn, settings) : { late: false, lateMinutes: 0 }),
      };
      if (existing.exists) tx.update(ref, { ...data, ...updatedMeta(req.user) }); else tx.create(ref, { ...data, ...createdMeta(req.user) });
      audit(tx, req.user, { action: 'attendance_correction', entity: 'attendance', entityId: ref.id, summary: `Corrected attendance of ${employee.fullName} on ${b.date} to ${b.status}` });
    });
    await invalidateHrms();
    return s.send(toRecord(await ref.get()));
  });
}
