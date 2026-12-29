import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { caller, makeUser, tokenFor, useProject, type Session } from './helpers.js';

useProject('auth');
const { buildApp } = await import('../src/app.js');
const { auth, db } = await import('../src/config/firebase.js');

const app = await buildApp({ logger: false });
let owner: Session, hr: Session, manager: Session, employee: Session, exec: Session;

before(async () => {
  [owner, hr, manager, employee, exec] = await Promise.all([
    makeUser(app, 'Owner', ['owner']), makeUser(app, 'Hr', ['hr_admin']), makeUser(app, 'Manager', ['sales_manager']), makeUser(app, 'Employee', ['employee']), makeUser(app, 'Exec', ['sales_exec']),
  ]);
});
after(() => app.close());

test('health and public branding need no login; everything else does', async () => {
  const anonymous = caller(app);
  assert.equal((await anonymous('GET', '/health')).status, 200);
  assert.deepEqual(Object.keys((await anonymous('GET', '/settings/public')).body.data).sort(), ['companyName', 'logo']);
  for (const url of ['/auth/me', '/users', '/hrms/dashboard', '/hrms/employees', '/hrms/payroll', '/crm/dashboard', '/crm/leads', '/settings/export', '/audit-logs', '/notifications']) {
    assert.equal((await anonymous('GET', url)).status, 401, url);
  }
  assert.equal((await caller(app, 'forged.token.value')('GET', '/auth/me')).status, 401);
});

test('a Firebase login without a company account is refused', async () => {
  const { uid } = await auth().createUser({ email: 'stranger@example.test', password: 'whatever-1' });
  const res = await caller(app, tokenFor(uid))('GET', '/auth/me');
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'NO_ACCOUNT');
});

test('role matrix is enforced by the API', async () => {
  const matrix: [string, string, Record<'owner' | 'hr' | 'manager' | 'employee' | 'exec', boolean>][] = [
    ['GET', '/hrms/dashboard', { owner: true, hr: true, manager: false, employee: false, exec: false }],
    ['GET', '/hrms/dashboard/me', { owner: true, hr: true, manager: false, employee: true, exec: false }],
    ['GET', '/hrms/employees', { owner: true, hr: true, manager: false, employee: false, exec: false }],
    ['GET', '/hrms/employees/export', { owner: true, hr: true, manager: false, employee: false, exec: false }],
    ['GET', '/hrms/employees/export/salaries', { owner: true, hr: true, manager: false, employee: false, exec: false }],
    ['GET', '/hrms/payroll/export', { owner: true, hr: true, manager: false, employee: false, exec: false }],
    ['GET', '/hrms/attendance/daily', { owner: true, hr: true, manager: false, employee: false, exec: false }],
    ['GET', '/hrms/holidays?year=2026', { owner: true, hr: true, manager: false, employee: true, exec: false }],
    ['GET', '/crm/dashboard', { owner: true, hr: false, manager: true, employee: false, exec: true }],
    ['GET', '/crm/leads', { owner: true, hr: false, manager: true, employee: false, exec: true }],
    ['GET', '/crm/deals/board', { owner: true, hr: false, manager: true, employee: false, exec: true }],
    ['GET', '/crm/reports?from=2026-01-01&to=2026-12-31', { owner: true, hr: false, manager: true, employee: false, exec: false }],
    ['GET', '/users', { owner: true, hr: false, manager: false, employee: false, exec: false }],
    ['GET', '/settings/overview', { owner: true, hr: false, manager: false, employee: false, exec: false }],
    ['GET', '/settings/export', { owner: true, hr: false, manager: false, employee: false, exec: false }],
    ['GET', '/audit-logs', { owner: true, hr: false, manager: false, employee: false, exec: false }],
  ];
  const sessions = { owner, hr, manager, employee, exec };
  await Promise.all(Object.keys(sessions).map(async (role) => {
    for (const [method, url, access] of matrix) {
      const allowed = access[role as keyof typeof sessions];
      const res = await sessions[role as keyof typeof sessions].call(method as 'GET', url);
      assert.equal(res.status, allowed ? 200 : 403, `${role} ${url} -> ${res.status} ${res.text.slice(0, 200)}`);
    }
  }));
});

test('combined roles add up', async () => {
  const both = await makeUser(app, 'Both', ['employee', 'sales_exec']);
  assert.equal((await both.call('GET', '/crm/leads')).status, 200);
  assert.equal((await both.call('GET', '/hrms/dashboard/me')).status, 200);
  assert.equal((await both.call('GET', '/hrms/employees')).status, 403);
});

test('only the admin manages users; new users receive one-time credentials and a password setup link', async () => {
  const body = { displayName: 'New Person', email: 'New.Person@Example.test', roles: ['employee'] };
  for (const s of [hr, manager, employee, exec]) assert.equal((await s.call('POST', '/users', body)).status, 403);
  const created = await owner.call('POST', '/users', body);
  assert.equal(created.status, 200, created.text);
  assert.match(created.body.data.loginId, /^EMP-\d{4,}$/);
  assert.ok(created.body.data.temporaryPassword.length >= 24);
  assert.equal((await owner.call('POST', '/users', body)).status, 409);
  assert.equal((await owner.call('POST', '/users', { ...body, email: 'x@example.test', roles: ['superuser'] })).status, 400);
  assert.match((await owner.call('POST', `/users/${created.body.data.id}/password-link`)).body.data.link, /^http/);
  const saved = (await db().collection('users').doc(created.body.data.id).get()).data()!;
  assert.equal(saved.email, 'new.person@example.test');
  assert.deepEqual(saved.roles, ['EMPLOYEE']);
  assert.equal(saved.loginId, created.body.data.loginId);
  assert.equal(saved.mustChangePassword, true);
  assert.equal('temporaryPassword' in saved, false);
});

test('login ID sign-in hides email mapping and enforces a real first password change', async (t) => {
  // With only an API key the Auth emulator uses the project it was started with. Each test file has its own project, so name it;
  // the emulator still checks the passwords and tokens itself.
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => (String(url).includes('identitytoolkit.googleapis.com/v1/accounts:')
    ? realFetch(String(url).split('?')[0]!, { ...init, headers: { ...init.headers, authorization: 'Bearer owner' }, body: JSON.stringify({ ...JSON.parse(String(init.body)), targetProjectId: process.env.FIREBASE_PROJECT_ID }) })
    : realFetch(url, init)));
  const created = await owner.call('POST', '/users', { displayName: 'ID Login Person', email: 'id-login@example.test', roles: ['EMPLOYEE'], temporaryPassword: 'TemporaryPass123!' });
  const { loginId } = created.body.data;
  assert.equal((await caller(app)('POST', '/auth/login-id', { loginId, password: 'wrong-password' })).status, 401);
  const signIn = await caller(app)('POST', '/auth/login-id', { loginId, password: 'TemporaryPass123!' });
  assert.equal(signIn.status, 200, signIn.text);
  assert.equal('email' in signIn.body.data, false);
  const tokenResponse = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-key`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: signIn.body.data.customToken, returnSecureToken: true }) });
  const token = (await tokenResponse.json() as { idToken: string }).idToken;
  assert.equal((await caller(app, token)('GET', '/notifications')).body.error.code, 'PASSWORD_CHANGE_REQUIRED');
  assert.equal((await caller(app, token)('GET', '/auth/me')).body.data.user.mustChangePassword, true);
  assert.equal((await caller(app, token)('POST', '/auth/complete-password-change', {})).status, 409);
  await new Promise((r) => setTimeout(r, 1100)); // Firebase records the password change time in whole seconds
  const changed = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:update?key=demo-key`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ localId: created.body.data.id, password: 'NewPassword123!' }) });
  assert.equal(changed.ok, true);
  // Changing the password ends the old session: the old password stops working and the new one signs in.
  assert.equal((await caller(app)('POST', '/auth/login-id', { loginId, password: 'TemporaryPass123!' })).status, 401);
  assert.equal((await caller(app)('POST', '/auth/login-id', { loginId, password: 'NewPassword123!' })).status, 200);
  const renewed = tokenFor(created.body.data.id);
  assert.equal((await caller(app, renewed)('GET', '/notifications')).body.error.code, 'PASSWORD_CHANGE_REQUIRED');
  assert.equal((await caller(app, renewed)('POST', '/auth/complete-password-change', {})).status, 200);
  assert.equal((await caller(app, renewed)('GET', '/notifications')).status, 200);
});

test('deactivation takes effect on the very next request and survives reactivation for old tokens', async () => {
  const target = await makeUser(app, 'Leaver', ['hr_admin']);
  assert.equal((await target.call('GET', '/hrms/employees')).status, 200);
  await new Promise((r) => setTimeout(r, 1100)); // auth_time has one-second precision
  assert.equal((await owner.call('PATCH', `/users/${target.uid}`, { active: false })).status, 200);
  const blocked = await target.call('GET', '/hrms/employees');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'ACCOUNT_DISABLED');
  assert.equal((await auth().getUser(target.uid)).disabled, true);
  assert.equal((await owner.call('PATCH', `/users/${target.uid}`, { active: true })).status, 200);
  assert.equal((await target.call('GET', '/hrms/employees')).status, 401, 'token issued before deactivation stays dead');
});

test('role changes apply immediately', async () => {
  const target = await makeUser(app, 'Switcher', ['employee']);
  assert.equal((await target.call('GET', '/crm/leads')).status, 403);
  await owner.call('PATCH', `/users/${target.uid}`, { roles: ['sales_exec'] });
  assert.equal((await target.call('GET', '/crm/leads')).status, 200);
  assert.equal((await target.call('GET', '/hrms/dashboard/me')).status, 403);
});

test('the company cannot lose its last owner', async () => {
  assert.equal((await owner.call('PATCH', `/users/${owner.uid}`, { active: false })).status, 400);
  assert.equal((await owner.call('PATCH', `/users/${owner.uid}`, { roles: ['employee'] })).status, 400);
  const second = await makeUser(app, 'Second', ['owner']);
  assert.equal((await second.call('PATCH', `/users/${owner.uid}`, { roles: ['owner', 'employee'] })).status, 200);
  assert.equal((await owner.call('PATCH', `/users/${second.uid}`, { active: false })).status, 200);
});

test('requests are strictly validated and errors reveal nothing internal', async () => {
  const unknown = await owner.call('POST', '/crm/leads', { fullName: 'A', source: 'website', isAdmin: true });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, 'VALIDATION_ERROR');
  assert.equal((await owner.call('POST', '/crm/leads', { fullName: 5, source: 'website' })).status, 400);
  assert.equal((await owner.call('POST', '/crm/leads', { fullName: '   ', source: 'website' })).status, 400);
  assert.equal((await owner.call('GET', '/crm/leads?assignedTo=x&evil=1')).status, 400);
  assert.equal((await owner.call('GET', '/crm/leads?limit=5000')).status, 400);
  assert.equal((await owner.call('GET', '/crm/leads/..%2Fusers')).status, 400);
  const missing = await owner.call('GET', '/crm/leads/doesnotexist');
  assert.equal(missing.status, 404);
  assert.ok(!/stack|node_modules|firestore/i.test(missing.text));
  assert.equal((await owner.call('GET', '/nope')).status, 404);
});

test('CORS only allows the configured frontend', async () => {
  const preflight = (origin: string) => app.inject({ method: 'OPTIONS', url: '/api/v1/auth/me', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
  assert.equal((await preflight('http://localhost:3000')).headers['access-control-allow-origin'], 'http://localhost:3000');
  assert.equal((await preflight('https://evil.example')).headers['access-control-allow-origin'], undefined);
});

test('sign-in attempts are limited separately from normal use', async () => {
  const attempt = () => app.inject({ method: 'POST', url: '/api/v1/auth/login-id', remoteAddress: '10.9.8.7', payload: { loginId: 'NONE-0001', password: 'wrong-password' } });
  for (let i = 0; i < 40; i++) await app.inject({ url: '/api/v1/health', remoteAddress: '10.9.8.7' });
  for (let i = 0; i < 20; i++) assert.equal((await attempt()).statusCode, 401);
  assert.equal((await attempt()).statusCode, 429);
});
