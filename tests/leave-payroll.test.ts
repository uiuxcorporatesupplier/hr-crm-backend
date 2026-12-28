import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { day, makeUser, useProject, type Session } from './helpers.js';

useProject('leave');
const { buildApp } = await import('../src/app.js');
const { settingsRef } = await import('../src/modules/settings/service.js');

const app = await buildApp({ logger: false });
let owner: Session, hr: Session, asha: Session, ravi: Session;
let ashaId: string, raviId: string, hrEmpId: string;
const nextYear = Number(day().slice(0, 4)) + 1;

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

test('leave: working days, balance, overlap and approval', async () => {
  await owner.call('POST', '/hrms/holidays', { name: 'Mid Break', date: `${nextYear}-03-11` });
  const ask = (s: Session, startDate: string, endDate: string, type = 'casual') => s.call('POST', '/hrms/leaves', { type, startDate, endDate, reason: 'Family' });
  assert.equal((await ask(asha, `${nextYear}-03-12`, `${nextYear}-03-10`)).status, 400);
  assert.equal((await ask(asha, `${nextYear}-12-30`, `${nextYear + 1}-01-02`)).status, 400);
  assert.equal((await ask(asha, `${nextYear}-03-11`, `${nextYear}-03-11`)).status, 400, 'holiday only');

  const requested = await ask(asha, `${nextYear}-03-10`, `${nextYear}-03-12`);
  assert.equal(requested.status, 200, requested.text);
  const id = requested.body.data.id;
  const balance = async () => (await asha.call('GET', `/hrms/leaves/balance?year=${nextYear}`)).body.data.balances.find((b: any) => b.type === 'casual');
  assert.deepEqual(await balance(), { type: 'casual', allowance: 5, used: 0, pending: 2, available: 3 });
  assert.equal((await ask(asha, `${nextYear}-03-12`, `${nextYear}-03-13`)).status, 409, 'overlap');
  assert.equal((await ask(asha, `${nextYear}-04-01`, `${nextYear}-04-04`)).status, 409, 'over balance');
  assert.equal((await ask(asha, `${nextYear}-04-01`, `${nextYear}-04-20`, 'unpaid')).status, 200, 'unpaid has no limit');

  assert.equal((await asha.call('POST', `/hrms/leaves/${id}/decision`, { decision: 'approved' })).status, 403);
  assert.equal((await ravi.call('POST', `/hrms/leaves/${id}/cancel`)).status, 403);
  const decisions = await Promise.all([hr.call('POST', `/hrms/leaves/${id}/decision`, { decision: 'approved', remarks: 'Enjoy' }), owner.call('POST', `/hrms/leaves/${id}/decision`, { decision: 'rejected' })]);
  assert.deepEqual(decisions.map((d) => d.status).sort(), [200, 409], 'only one decision wins');
  const status = (await asha.call('GET', '/hrms/leaves')).body.data.find((l: any) => l.id === id).status;
  assert.deepEqual(await balance(), { type: 'casual', allowance: 5, used: status === 'approved' ? 2 : 0, pending: 0, available: status === 'approved' ? 3 : 5 });
  assert.ok((await asha.call('GET', '/notifications')).body.data.items.some((n: any) => n.title === `Leave ${status}`));
});

test('leave: simultaneous overlapping requests cannot both be stored', async () => {
  const body = { type: 'paid', startDate: `${nextYear}-06-01`, endDate: `${nextYear}-06-03`, reason: 'Trip' };
  const results = await Promise.all([ravi.call('POST', '/hrms/leaves', body), ravi.call('POST', '/hrms/leaves', body)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
});

test('leave: rejection and cancellation give days back; HR cannot approve their own', async () => {
  const body = { type: 'sick', startDate: `${nextYear}-07-01`, endDate: `${nextYear}-07-02`, reason: 'Checkup' };
  const sick = async () => (await hr.call('GET', `/hrms/leaves/balance?year=${nextYear}`)).body.data.balances.find((b: any) => b.type === 'sick').available;
  const id = (await hr.call('POST', '/hrms/leaves', body)).body.data.id;
  assert.equal(await sick(), 1);
  assert.equal((await hr.call('POST', `/hrms/leaves/${id}/decision`, { decision: 'approved' })).status, 403);
  assert.equal((await owner.call('POST', `/hrms/leaves/${id}/decision`, { decision: 'approved' })).status, 200);
  assert.equal(await sick(), 1);
  const calendar = await hr.call('GET', `/hrms/leaves/calendar?month=${nextYear}-07`);
  assert.equal(calendar.body.data.length, 1);
  assert.equal((await ravi.call('GET', `/hrms/leaves/calendar?month=${nextYear}-07`)).body.data.length, 0);
  assert.equal((await owner.call('POST', `/hrms/leaves/${id}/cancel`)).status, 200);
  assert.equal(await sick(), 3);
  const second = (await hr.call('POST', '/hrms/leaves', body)).body.data.id;
  await owner.call('POST', `/hrms/leaves/${second}/decision`, { decision: 'rejected', remarks: 'No cover' });
  assert.equal(await sick(), 3);
});

test('approved leave shows up in attendance', async () => {
  const date = day(-5);
  const res = await hr.call('POST', '/hrms/leaves', { employeeId: raviId, type: 'sick', startDate: date, endDate: date, reason: 'Fever' });
  assert.equal(res.status, 200, res.text);
  await hr.call('POST', `/hrms/leaves/${res.body.data.id}/decision`, { decision: 'approved' });
  const daily = (await hr.call('GET', `/hrms/attendance/daily?date=${date}`)).body.data;
  assert.equal(daily.rows.find((r: any) => r.employeeId === raviId).status, 'leave');
  assert.equal(daily.summary.leave, 1);
});

test('payroll: calculation, duplicates, workflow and visibility', async () => {
  const month = '2026-11';
  const body = { employeeId: ashaId, month, basicSalary: 5_000_000, allowances: 250_050, bonus: 100_000, deductions: 50_025 };
  assert.equal((await asha.call('POST', '/hrms/payroll', body)).status, 403);
  const id = (await hr.call('POST', '/hrms/payroll', body)).body.data.id;
  assert.equal((await hr.call('GET', `/hrms/payroll/${id}`)).body.data.netSalary, 5_300_025);
  assert.equal((await hr.call('POST', '/hrms/payroll', body)).status, 409);
  assert.equal((await hr.call('POST', '/hrms/payroll', { ...body, month: '2026-10', basicSalary: 10.5 })).status, 400);
  assert.equal((await hr.call('POST', '/hrms/payroll', { ...body, month: '2026-10', deductions: 99_000_000 })).status, 400);
  assert.equal((await hr.call('PATCH', `/hrms/payroll/${id}`, { bonus: 0 })).status, 200);
  assert.equal((await hr.call('GET', `/hrms/payroll/${id}`)).body.data.netSalary, 5_200_025);

  assert.equal((await asha.call('GET', `/hrms/payroll/${id}`)).status, 404, 'drafts are hidden from employees');
  assert.equal((await hr.call('POST', `/hrms/payroll/${id}/status`, { status: 'paid', paymentDate: '2026-11-30' })).status, 409);
  assert.equal((await hr.call('POST', `/hrms/payroll/${id}/status`, { status: 'approved' })).status, 200);
  assert.equal((await hr.call('PATCH', `/hrms/payroll/${id}`, { bonus: 1 })).status, 409);
  assert.equal((await hr.call('POST', `/hrms/payroll/${id}/status`, { status: 'paid' })).status, 400);
  assert.equal((await hr.call('POST', `/hrms/payroll/${id}/status`, { status: 'paid', paymentDate: '2026-11-30', paymentReference: 'TX1' })).status, 200);
  assert.equal((await hr.call('DELETE', `/hrms/payroll/${id}`)).status, 409);

  assert.equal((await asha.call('GET', `/hrms/payroll/${id}`)).body.data.paymentDate, '2026-11-30');
  assert.equal((await ravi.call('GET', `/hrms/payroll/${id}`)).status, 404);
  assert.deepEqual((await asha.call('GET', '/hrms/payroll')).body.data.map((p: any) => p.id), [id]);
  assert.equal((await ravi.call('GET', '/hrms/payroll')).body.data.length, 0);

  const generated = (await hr.call('POST', '/hrms/payroll/generate', { month })).body.data;
  assert.deepEqual(generated, { created: 1, existing: 1, withoutSalary: ['Hema HR'] });
  assert.equal((await hr.call('POST', '/hrms/payroll/generate', { month })).body.data.created, 0);
  assert.match((await hr.call('GET', `/hrms/payroll/export?month=${month}`)).text, /2026-11,EMP-0001,Asha Rao,50000,2500\.5,0,500\.25,52000\.25,paid,2026-11-30,TX1/);
});
