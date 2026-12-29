import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startFakeUpstash } from './fake-upstash.js';
import { day, makeUser, useProject, type Session } from './helpers.js';

useProject('admin');
const redis = await startFakeUpstash();
process.env.UPSTASH_REDIS_REST_URL = redis.url;
process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
const { buildApp } = await import('../src/app.js');
const { auth, db } = await import('../src/config/firebase.js');
const { COLLECTIONS } = await import('../src/config/constants.js');
const { createBackup, restoreBackup } = await import('../scripts/lib/backup.js');

const app = await buildApp({ logger: false });
let owner: Session, manager: Session, exec: Session;

before(async () => { [owner, manager, exec] = await Promise.all([makeUser(app, 'Owner', ['owner']), makeUser(app, 'Manager', ['sales_manager']), makeUser(app, 'Exec', ['sales_exec'])]); });
after(async () => { await app.close(); await redis.close(); });

test('settings: owner-only, validated, and cached copy is refreshed on change', async () => {
  assert.equal((await manager.call('PATCH', '/settings', { companyName: 'Hacked' })).status, 403);
  assert.equal((await owner.call('PATCH', '/settings', { timezone: 'Mars/Base' })).status, 400);
  assert.equal((await owner.call('PATCH', '/settings', { currency: 'ZZZ' })).status, 400);
  assert.equal((await owner.call('PATCH', '/settings', { officeStart: '19:00' })).status, 400);
  await owner.call('GET', '/auth/me');
  assert.ok(redis.store.has('company:settings'));
  assert.equal((await owner.call('PATCH', '/settings', { companyName: 'Acme Works', leaveAllowances: { casual: 7, sick: 7, paid: 7 } })).status, 200);
  const me = (await manager.call('GET', '/auth/me')).body.data;
  assert.equal(me.settings.companyName, 'Acme Works');
  assert.equal(me.settings.leaveAllowances.casual, 7);
});

test('departments: unique, renamable, protected while in use', async () => {
  const id = (await owner.call('POST', '/settings/departments', { name: 'Finance' })).body.data.id;
  assert.equal((await owner.call('POST', '/settings/departments', { name: ' finance ' })).status, 409);
  const employee = (await owner.call('POST', '/hrms/employees', { fullName: 'Fin One', joiningDate: '2025-01-01', employmentType: 'full_time', departmentId: id })).body.data.id;
  assert.equal((await owner.call('DELETE', `/settings/departments/${id}`)).status, 409);
  await owner.call('PATCH', `/hrms/employees/${employee}`, { departmentId: null });
  assert.equal((await owner.call('PATCH', `/settings/departments/${id}`, { name: 'Accounts' })).status, 200);
  assert.equal((await owner.call('DELETE', `/settings/departments/${id}`)).status, 200);
});

test('departments and designations: HR can add, only the owner renames or removes', async () => {
  const hr = await makeUser(app, 'Hema', ['hr_admin']);
  for (const list of ['departments', 'designations']) {
    const added = await hr.call('POST', `/settings/${list}`, { name: 'Added by HR' });
    assert.equal(added.status, 200, added.text);
    assert.equal((await hr.call('PATCH', `/settings/${list}/${added.body.data.id}`, { name: 'Other' })).status, 403);
    assert.equal((await hr.call('DELETE', `/settings/${list}/${added.body.data.id}`)).status, 403);
    assert.equal((await manager.call('POST', `/settings/${list}`, { name: 'Not allowed' })).status, 403);
  }
});

test('logo only accepts small raster images', async () => {
  assert.equal((await owner.call('PUT', '/settings/logo', { logo: 'data:image/svg+xml;base64,PHN2Zz4=' })).status, 400);
  assert.equal((await owner.call('PUT', '/settings/logo', { logo: 'https://evil.example/x.png' })).status, 400);
  assert.equal((await owner.call('PUT', '/settings/logo', { logo: 'data:image/png;base64,iVBORw0KGgo=' })).status, 200);
});

test('dashboard cache is scoped per user and invalidated by writes', async () => {
  const leads = async (s: Session) => (await s.call('GET', '/crm/dashboard')).body.data.totalLeads;
  assert.deepEqual([await leads(manager), await leads(exec)], [0, 0]);
  assert.ok(redis.store.has('dashboard:crm:summary:all') && redis.store.has(`dashboard:crm:summary:${exec.uid}`));
  // Prove the cache is really used: a direct database write is not visible until something invalidates it.
  await db().collection('leads').doc('ghost').set({ archived: false, assignedTo: manager.uid, status: 'new' });
  assert.equal(await leads(manager), 0);
  await manager.call('POST', '/crm/leads', { fullName: 'Fresh', source: 'website' });
  assert.deepEqual([await leads(manager), await leads(exec)], [2, 0]);
  await db().collection('leads').doc('ghost').delete();
});

test('Redis never holds names, salaries, emails or tokens', async () => {
  const id = (await owner.call('POST', '/hrms/employees', { fullName: 'Secret Person', email: 'secret@example.test', joiningDate: '2025-01-01', employmentType: 'full_time', basicSalary: 9_876_543 })).body.data.id;
  await owner.call('POST', '/hrms/payroll', { employeeId: id, month: day().slice(0, 7), basicSalary: 9_876_543 });
  const dash = (await owner.call('GET', '/hrms/dashboard')).body.data;
  assert.equal(dash.payrollTotal, 9_876_543);
  assert.ok(redis.store.has('dashboard:hrms:summary'));
  const everything = JSON.stringify([...redis.store, redis.calls]);
  assert.ok(!/Secret Person|secret@example|9876543|Bearer|eyJ/.test(everything));
});

test('a Redis outage falls back to Firestore', async () => {
  redis.fail(true);
  assert.equal((await manager.call('GET', '/crm/dashboard')).status, 200);
  assert.equal((await owner.call('PATCH', '/settings', { phone: '123' })).status, 200);
  redis.fail(false);
});

test('rate limiting still applies while Redis is unavailable', async () => {
  const heavy = await makeUser(app, 'Heavy', ['owner']);
  const statuses = [];
  for (let i = 0; i < 18; i++) statuses.push((await heavy.call('GET', '/crm/leads/export')).status);
  assert.equal(statuses.filter((x) => x === 200).length, 15);
  assert.equal(statuses.at(-1), 429);
  assert.equal((await heavy.call('GET', '/crm/leads')).status, 200, 'normal use is not blocked by the export limit');
});

test('notifications are private to their recipient', async () => {
  await manager.call('POST', '/crm/leads', { fullName: 'For Exec', source: 'website', assignedTo: exec.uid });
  const mine = (await exec.call('GET', '/notifications')).body.data;
  assert.equal(mine.unread, 1);
  assert.equal((await manager.call('POST', `/notifications/${mine.items[0].id}/read`)).status, 404);
  assert.equal((await exec.call('POST', '/notifications/read-all')).body.data.updated, 1);
  assert.equal((await exec.call('GET', '/notifications')).body.data.unread, 0);
});

test('owner export is complete, valid JSON and audited', async () => {
  const res = await owner.call('GET', '/settings/export');
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ['exportedAt', ...COLLECTIONS.filter((name) => name !== 'candidateDocumentParts')].sort());
  assert.ok(res.body.employees.some((e: any) => e.fullName === 'Secret Person'));
  assert.ok((await owner.call('GET', '/audit-logs?entity=settings')).body.data.some((a: any) => a.action === 'export'));
});

test('backup restores every document exactly and detects damage', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'company-backup-'));
  const snapshot = async () => {
    const all: Record<string, unknown> = {};
    for (const name of COLLECTIONS) for (const d of (await db().collection(name).get()).docs) all[`${name}/${d.id}`] = d.data();
    return all;
  };
  const wipe = async () => { for (const name of COLLECTIONS) for (const d of (await db().collection(name).get()).docs) await d.ref.delete(); };
  try {
    const original = await snapshot();
    const { dir, manifest } = await createBackup(root);
    assert.equal(Object.values(manifest.collections).reduce((n, c) => n + c.count, 0), Object.keys(original).length);
    await assert.rejects(restoreBackup(dir), /already has data/);
    await wipe();
    await auth().deleteUser(exec.uid);
    const result = await restoreBackup(dir, { recreateLogins: true });
    assert.equal(result.logins, 1);
    assert.deepEqual(await snapshot(), original);
    assert.equal((await auth().getUser(exec.uid)).email, 'exec@example.test');
    assert.equal((await owner.call('GET', '/crm/leads')).status, 200, 'the app works on restored data');
    await appendFile(path.join(dir, 'leads.jsonl'), '{"id":"x","data":{}}\n');
    await assert.rejects(restoreBackup(dir, { overwrite: true }), /checksum/);
    assert.ok((await readFile(path.join(dir, 'employeeSalaries.jsonl'), 'utf8')).includes('9876543'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
