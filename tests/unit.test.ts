import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { useProject } from './helpers.js';

useProject('unit');
const dates = await import('../src/utils/dates.js');
const { toCsv, major } = await import('../src/utils/csv.js');
const { searchTokens, normalizeSearch } = await import('../src/utils/search.js');
const { lateness, workResult, resolveDay, summarize } = await import('../src/modules/hrms/attendance.service.js');
const { netSalary } = await import('../src/modules/hrms/payroll.js');
const { DEFAULT_SETTINGS } = await import('../src/modules/settings/service.js');
const { buildIndexes } = await import('../scripts/generate-indexes.js');

test('wall-clock times convert to the right instant, including across DST', () => {
  assert.equal(dates.zonedToInstant('2026-12-27', '09:00', 'Asia/Kolkata').toISOString(), '2026-12-27T03:30:00.000Z');
  assert.equal(dates.zonedToInstant('2026-07-01', '09:00', 'America/New_York').toISOString(), '2026-07-01T13:00:00.000Z');
  assert.equal(dates.zonedToInstant('2026-01-01', '09:00', 'America/New_York').toISOString(), '2026-01-01T14:00:00.000Z');
  assert.equal(dates.zonedToInstant('2026-03-08', '03:30', 'America/New_York').toISOString(), '2026-03-08T07:30:00.000Z');
});

test('the attendance date follows the company timezone, not UTC', () => {
  const instant = new Date('2026-12-26T20:00:00Z');
  assert.equal(dates.dateIn('Asia/Kolkata', instant), '2026-12-27');
  assert.equal(dates.dateIn('America/New_York', instant), '2026-12-26');
  assert.equal(dates.dateIn('Asia/Kolkata', new Date('2026-12-26T18:30:00Z')), '2026-12-27');
});

test('month helpers handle leap years and year ends', () => {
  assert.deepEqual(dates.monthBounds('2028-02'), { start: '2028-02-01', end: '2028-02-29' });
  assert.equal(dates.addMonths('2026-12', 1), '2027-01');
  assert.equal(dates.addMonths('2026-01', -1), '2025-12');
});

test('lateness respects the grace period', () => {
  const at = (time: string) => dates.zonedToInstant('2026-12-28', time, 'Asia/Kolkata');
  assert.deepEqual(lateness(at('08:45'), DEFAULT_SETTINGS), { late: false, lateMinutes: 0 });
  assert.deepEqual(lateness(at('09:10'), DEFAULT_SETTINGS), { late: false, lateMinutes: 0 });
  assert.deepEqual(lateness(at('09:11'), DEFAULT_SETTINGS), { late: true, lateMinutes: 11 });
});

test('short days become half days', () => {
  const at = (time: string) => dates.zonedToInstant('2026-12-28', time, 'Asia/Kolkata');
  assert.deepEqual(workResult(at('09:00'), at('18:00'), DEFAULT_SETTINGS), { workedMinutes: 540, status: 'present' });
  assert.deepEqual(workResult(at('09:00'), at('12:59'), DEFAULT_SETTINGS), { workedMinutes: 239, status: 'half_day' });
  assert.equal(workResult(at('09:00'), at('13:00'), DEFAULT_SETTINGS).status, 'present');
});

test('unrecorded days resolve by joining date, holiday, weekly off, leave, then absence', () => {
  const employee = { id: 'e1', joiningDate: '2026-12-02' };
  const context = {
    records: new Map([['e1_2026-12-03', { status: 'present', late: true, lateMinutes: 20, workedMinutes: 480, source: 'self' }]]),
    leaves: [{ employeeId: 'e1', startDate: '2026-12-07', endDate: '2026-12-08', type: 'sick' }, { employeeId: 'other', startDate: '2026-12-09', endDate: '2026-12-09', type: 'sick' }],
    holidays: new Map([['2026-12-08', 'Founders Day']]), settings: DEFAULT_SETTINGS, today: '2026-12-10',
  };
  const status = (d: string) => resolveDay(employee, d, context).status;
  assert.equal(status('2026-12-01'), 'not_joined');
  assert.equal(status('2026-12-03'), 'present');
  assert.equal(status('2026-12-05'), 'day_off');
  assert.equal(status('2026-12-07'), 'leave');
  assert.equal(status('2026-12-08'), 'holiday');
  assert.equal(status('2026-12-09'), 'absent');
  assert.equal(status('2026-12-11'), 'upcoming');
  const total = summarize(dates.eachDay('2026-12-01', '2026-12-11').map((d) => resolveDay(employee, d, context)));
  assert.deepEqual(total, { present: 1, halfDay: 0, absent: 4, leave: 1, holiday: 1, late: 1, workedMinutes: 480 });
});

test('net salary is exact in minor units and never negative', () => {
  assert.equal(netSalary({ basicSalary: 5_000_010, allowances: 20, bonus: 5, deductions: 35 }), 5_000_000);
  assert.throws(() => netSalary({ basicSalary: 100, allowances: 0, bonus: 0, deductions: 101 }), /Deductions/);
});

test('CSV escapes delimiters and neutralises formulas', () => {
  const csv = toCsv([['Name', (r: { n: unknown }) => r.n]], [{ n: 'a,"b"' }, { n: '=HYPERLINK("x")' }, { n: '+91 98' }, { n: -5 }, { n: null }]);
  assert.deepEqual(csv.split('\r\n'), ['Name', '"a,""b"""', '"\'=HYPERLINK(""x"")"', "'+91 98", '-5', '']);
  assert.equal(major(123_456, 'INR'), 1234.56);
  assert.equal(major(5000, 'JPY'), 5000);
});

test('search matches any word start, accents and phone digits', () => {
  const tokens = searchTokens('Ásha Devi Rao', 'EMP-0001', '+91 98765 43210');
  for (const term of ['asha', 'ASHA D', 'rao', 'devi r', 'emp-0', '9198765']) assert.ok(tokens.includes(normalizeSearch(term)), term);
  assert.ok(!tokens.includes('sha'));
});

test('firestore.indexes.json is in sync with the declared queries and within the free-tier limit', () => {
  const built = buildIndexes();
  assert.deepEqual(JSON.parse(readFileSync(new URL('../../firestore.indexes.json', import.meta.url), 'utf8')), built);
  assert.ok(built.indexes.length <= 200, `${built.indexes.length} indexes`);
});
