import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { day, makeUser, useProject, type Session } from './helpers.js';

useProject('hrms');
const { buildApp } = await import('../src/app.js');
const { db } = await import('../src/config/firebase.js');
const { settingsRef } = await import('../src/modules/settings/service.js');

const app = await buildApp({ logger: false });
let owner: Session, hr: Session, asha: Session, ravi: Session;
let ashaId: string, raviId: string, hrEmpId: string;

before(async () => {
  // Every weekday is a working day so results do not depend on when the tests run.
  await settingsRef().set({ workingDays: [0, 1, 2, 3, 4, 5, 6], leaveAllowances: { casual: 5, sick: 3, paid: 10 } });
  owner = await makeUser(app, 'Owner', ['owner']);
  const add = async (fullName: string, extra = {}) => {
    const res = await owner.call('POST', '/hrms/employees', { fullName, joiningDate: '2024-01-15', employmentType: 'full_time', ...extra });
    assert.equal(res.status, 200, res.text);
    return res.body.data.id as string;
  };
  ashaId = await add('Asha Rao', { basicSalary: 5_000_000, internalNotes: 'Private HR note', email: 'asha@example.test' });
  raviId = await add('Ravi Kumar', { basicSalary: 4_000_000 });
  hrEmpId = await add('Hema HR');
  [hr, asha, ravi] = await Promise.all([makeUser(app, 'Hema', ['hr_admin'], hrEmpId), makeUser(app, 'Asha', ['employee'], ashaId), makeUser(app, 'Ravi', ['employee'], raviId)]);
});
after(() => app.close());

test('employees: codes, search, filters, sorting and cursor pagination', async () => {
  const all = await hr.call('GET', '/hrms/employees?sort=fullName:asc');
  assert.deepEqual(all.body.data.map((e: any) => [e.fullName, e.employeeCode]), [['Asha Rao', 'EMP-0001'], ['Hema HR', 'EMP-0003'], ['Ravi Kumar', 'EMP-0002']]);
  const first = await hr.call('GET', '/hrms/employees?limit=2');
  assert.equal(first.body.meta.total, 3);
  const second = await hr.call('GET', `/hrms/employees?limit=2&cursor=${first.body.meta.nextCursor}`);
  assert.deepEqual(second.body.data.map((e: any) => e.fullName), ['Ravi Kumar']);
  assert.equal(second.body.meta.nextCursor, null);
  assert.deepEqual((await hr.call('GET', '/hrms/employees?search=kum')).body.data.map((e: any) => e.fullName), ['Ravi Kumar']);
  assert.equal((await hr.call('GET', '/hrms/employees?status=inactive')).body.meta.total, 0);
  assert.equal((await hr.call('POST', '/hrms/employees', { fullName: 'Dup', employeeCode: 'EMP-0001', joiningDate: '2024-01-01', employmentType: 'intern' })).status, 409);
});

test('employees: salary and internal notes stay out of general responses', async () => {
  const list = await hr.call('GET', '/hrms/employees');
  assert.ok(!/5000000|basicSalary|Private HR note/.test(list.text));
  assert.ok((await hr.call('GET', `/hrms/employees/${ashaId}`)).text.includes('Private HR note'));
  const own = await asha.call('GET', `/hrms/employees/${ashaId}`);
  assert.equal(own.status, 200);
  assert.ok(!own.text.includes('internalNotes'));
  assert.equal((await asha.call('GET', `/hrms/employees/${ashaId}/salary`)).body.data.basicSalary, 5_000_000);
  assert.equal((await asha.call('GET', `/hrms/employees/${raviId}`)).status, 403);
  assert.equal((await asha.call('GET', `/hrms/employees/${raviId}/salary`)).status, 403);
  assert.equal((await asha.call('PATCH', `/hrms/employees/${ashaId}`, { fullName: 'Boss' })).status, 403);
  assert.equal((await asha.call('PUT', `/hrms/employees/${ashaId}/salary`, { basicSalary: 9 })).status, 403);
});

test('employees: update, archive, restore and audit without values', async () => {
  const { id } = (await hr.call('POST', '/hrms/employees', { fullName: 'Temp Person', joiningDate: '2025-05-01', employmentType: 'contract' })).body.data;
  assert.equal((await hr.call('PATCH', `/hrms/employees/${id}`, { reportingManagerId: id })).status, 400);
  assert.equal((await hr.call('PATCH', `/hrms/employees/${id}`, { phone: '12345', reportingManagerId: ashaId })).status, 200);
  assert.equal((await hr.call('GET', `/hrms/employees/${id}`)).body.data.reportingManagerName, 'Asha Rao');
  await hr.call('PUT', `/hrms/employees/${id}/salary`, { basicSalary: 777_777 });
  assert.equal((await hr.call('DELETE', `/hrms/employees/${id}`)).status, 200);
  assert.equal((await hr.call('GET', '/hrms/employees?search=temp')).body.meta.total, 0);
  assert.equal((await hr.call('GET', '/hrms/employees?search=temp&archived=true')).body.meta.total, 1);
  assert.equal((await hr.call('POST', `/hrms/employees/${id}/restore`)).status, 200);
  await hr.call('DELETE', `/hrms/employees/${id}`);
  const log = await owner.call('GET', '/audit-logs?entity=employees&limit=100');
  const actions = log.body.data.filter((a: any) => a.entityId === id).map((a: any) => a.action);
  assert.deepEqual(actions.sort(), ['archive', 'archive', 'create', 'restore', 'salary_change', 'update']);
  assert.ok(!log.text.includes('777777'));
});

test('attendance: check-in and check-out rules hold, even for simultaneous requests', async () => {
  assert.equal((await asha.call('POST', '/hrms/attendance/check-out')).status, 409);
  const results = await Promise.all([1, 2, 3].map(() => asha.call('POST', '/hrms/attendance/check-in')));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  const today = (await asha.call('GET', '/hrms/attendance/today')).body.data;
  assert.equal(today.date, day());
  assert.deepEqual([today.canCheckIn, today.canCheckOut], [false, true]);
  assert.ok(Math.abs(Date.parse(today.day.checkInAt) - Date.now()) < 30_000, 'server time is used');
  const out = await asha.call('POST', '/hrms/attendance/check-out');
  assert.equal(out.body.data.day.status, 'half_day');
  assert.equal((await asha.call('POST', '/hrms/attendance/check-out')).status, 409);
  assert.equal((await asha.call('POST', '/hrms/attendance/check-in')).status, 409);
});

test('attendance: a shift that crosses midnight closes yesterday\'s record', async () => {
  const { Timestamp } = await import('firebase-admin/firestore');
  const { dateToTs } = await import('../src/utils/dates.js');
  const id = `${hrEmpId}_${day(-1)}`;
  await db().collection('attendance').doc(id).set({ employeeId: hrEmpId, employeeName: 'Hema HR', date: dateToTs(day(-1)), checkInAt: Timestamp.fromMillis(Date.now() - 9 * 3_600_000), checkOutAt: null, status: 'present', late: false, lateMinutes: 0, source: 'self' });
  assert.equal((await hr.call('POST', '/hrms/attendance/check-out')).status, 200);
  const saved = (await db().collection('attendance').doc(id).get()).data()!;
  assert.equal(saved.workedMinutes, 540);
  assert.equal(saved.status, 'present');
  await db().collection('attendance').doc(id).delete();
});

test('attendance: corrections are HR-only, validated and audited', async () => {
  const date = day(-3);
  const body = { employeeId: raviId, date, status: 'present', checkIn: '09:30', checkOut: '18:00', reason: 'Forgot to check in' };
  assert.equal((await ravi.call('PUT', '/hrms/attendance/correction', body)).status, 403);
  const res = await hr.call('PUT', '/hrms/attendance/correction', body);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.body.data.workedMinutes, res.body.data.late, res.body.data.lateMinutes, res.body.data.date], [510, true, 30, date]);
  assert.equal((await hr.call('PUT', '/hrms/attendance/correction', { ...body, date: day(1) })).status, 400);
  assert.equal((await hr.call('PUT', '/hrms/attendance/correction', { ...body, checkIn: null })).status, 400);
  assert.equal((await hr.call('PUT', '/hrms/attendance/correction', { ...body, date: '2020-01-01' })).status, 400);
  const month = await ravi.call('GET', `/hrms/attendance/monthly?month=${date.slice(0, 7)}`);
  assert.equal(month.body.data.days.find((d: any) => d.date === date).status, 'present');
  assert.equal((await ravi.call('GET', `/hrms/attendance/monthly?month=${date.slice(0, 7)}&employeeId=${ashaId}`)).status, 403);
  const history = await ravi.call('GET', '/hrms/attendance');
  assert.ok(history.body.data.length && history.body.data.every((r: any) => r.employeeId === raviId));
  const csv = await hr.call('GET', `/hrms/attendance/export?month=${date.slice(0, 7)}`);
  assert.match(csv.text, new RegExp(`${date},EMP-0002,Ravi Kumar,present,09:30,18:00,8.5,Yes,30`));
});

test('tasks: assignment, employee limits and completion date', async () => {
  const id = (await hr.call('POST', '/hrms/tasks', { title: 'Prepare report', assigneeId: ashaId, dueDate: day(3), priority: 'high' })).body.data.id;
  await hr.call('POST', '/hrms/tasks', { title: 'Ravi only', assigneeId: raviId, dueDate: day(1) });
  assert.equal((await hr.call('POST', '/hrms/tasks', { title: 'Bad', assigneeId: ashaId, startDate: day(4), dueDate: day(3) })).status, 400);
  assert.deepEqual((await asha.call('GET', '/hrms/tasks')).body.data.map((t: any) => t.title), ['Prepare report']);
  assert.equal((await asha.call('GET', `/hrms/tasks?assigneeId=${raviId}`)).status, 403);
  assert.equal((await asha.call('PATCH', `/hrms/tasks/${id}`, { dueDate: day(9) })).status, 403);
  assert.equal((await ravi.call('PATCH', `/hrms/tasks/${id}`, { status: 'completed' })).status, 404);
  assert.equal((await asha.call('PATCH', `/hrms/tasks/${id}`, { status: 'completed', remarks: 'Done' })).status, 200);
  const done = (await hr.call('GET', '/hrms/tasks?status=completed&search=prepare')).body.data[0];
  assert.ok(done.completedAt);
  await hr.call('PATCH', `/hrms/tasks/${id}`, { status: 'in_progress' });
  assert.equal((await hr.call('GET', '/hrms/tasks?search=prepare')).body.data[0].completedAt, null);
  assert.equal((await hr.call('GET', '/hrms/tasks')).body.meta.total, 2);
  assert.ok((await asha.call('GET', '/notifications')).body.data.items.some((n: any) => n.title === 'New task assigned'));
});

test('holidays: one per date, movable, HR-managed', async () => {
  const add = (date: string, s = hr) => s.call('POST', '/hrms/holidays', { name: 'Festival', date });
  assert.equal((await add('2027-10-01', asha)).status, 403);
  assert.equal((await add('2027-10-01')).status, 200);
  assert.equal((await add('2027-10-01')).status, 409);
  assert.equal((await hr.call('PATCH', '/hrms/holidays/2027-10-01', { date: '2027-10-02', name: 'Festival day' })).status, 200);
  const october = (await asha.call('GET', '/hrms/holidays?year=2027')).body.data.filter((h: any) => h.date.startsWith('2027-10'));
  assert.deepEqual(october.map((h: any) => [h.id, h.name]), [['2027-10-02', 'Festival day']]);
  assert.equal((await hr.call('DELETE', '/hrms/holidays/2027-10-02')).status, 200);
});

test('dashboard numbers come from stored records', async () => {
  const d = (await hr.call('GET', '/hrms/dashboard')).body.data;
  const daily = (await hr.call('GET', '/hrms/attendance/daily')).body.data.summary;
  assert.equal(d.totalEmployees, 3);
  assert.equal(d.presentToday, daily.present + daily.halfDay);
  assert.equal(d.absentToday, daily.absent);
  assert.equal(d.pendingTasks, 2);
  assert.equal(d.weekly.length, 7);
  assert.equal(d.weekly.at(-1).onTime + d.weekly.at(-1).late, d.presentToday);
  assert.ok(d.recentActivity.length > 0);
  const me = (await asha.call('GET', '/hrms/dashboard/me')).body.data;
  assert.deepEqual([me.linked, me.openTasks], [true, 1]);
});
