import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { LEGACY_ROLES, normalizeRole, ROLES, type Role } from '../../config/constants.js';
import { auth, db } from '../../config/firebase.js';
import { invalidateCrm } from '../../utils/cache.js';
import { badRequest, conflict } from '../../utils/errors.js';
import { listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import { audit, createdMeta, getRecord, propagate, updatedMeta } from '../../utils/records.js';
import { searchTokens } from '../../utils/search.js';
import * as s from '../../utils/schema.js';

const roles = { type: 'array', items: s.oneOf([...ROLES, ...LEGACY_ROLES]), minItems: 1, maxItems: 4, uniqueItems: true };
const fields: s.Props = { displayName: s.text(120), roles, employeeId: s.optId, active: s.bool };
const createFields: s.Props = { ...fields, temporaryPassword: { type: 'string', minLength: 8, maxLength: 128, pattern: '\\S' } };
const item = s.obj({ ...s.META, displayName: s.out.s, loginId: s.out.ns, roles: s.out.strings, employeeId: s.out.ns, employeeName: s.out.ns, departmentId: s.out.ns, departmentName: s.out.ns, teamMemberCount: s.out.n, lastLoginAt: s.out.ns, active: s.out.b, email: s.out.s });
const col = () => db().collection('users');
const canonicalRoles = (roles: string[]): Role[] => [...new Set(roles.map(normalizeRole).filter((r): r is Role => r !== null))];
async function allocateLoginId(role: Role): Promise<string> {
  const prefix = role === 'ADMIN' ? 'ADMIN' : role === 'HR' ? 'HR' : role === 'MANAGER' ? 'MGR' : 'EMP';
  return db().runTransaction(async (tx) => {
    const ref = db().collection('settings').doc('counters');
    const data = (await tx.get(ref)).data() ?? {};
    const key = `LOGIN_${prefix}`;
    const next = Number(data[key] ?? 0) + 1;
    tx.set(ref, { [key]: next }, { merge: true });
    return `${prefix}-${String(next).padStart(4, '0')}`;
  });
}

async function assertEmployeeFree(employeeId: string, exceptUid?: string): Promise<string> {
  const [employee, linked] = await Promise.all([getRecord('employees', employeeId, 'Employee'), col().where('employeeId', '==', employeeId).get()]);
  if (linked.docs.some((d) => d.id !== exceptUid)) throw conflict('This employee is already linked to another user.');
  return employee.fullName;
}

export async function userRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'users.manage' }, schema: { querystring: listQuerySchema('users'), response: s.okList(item) } },
    async (req) => {
      const result = await runList('users', req.query as ListQuery);
      const [employees, departments] = await Promise.all([db().collection('employees').get(), db().collection('departments').get()]);
      const employeeById = new Map(employees.docs.map((d) => [d.id, d.data()]));
      const departmentById = new Map(departments.docs.map((d) => [d.id, d.data().name as string]));
      const items = result.items.map((row) => {
        const value = row as DocumentData;
        const employee = value.employeeId ? employeeById.get(value.employeeId) : undefined;
        const teamMemberCount = value.employeeId ? employees.docs.filter((d) => d.data().reportingManagerId === value.employeeId && d.data().archived !== true).length : 0;
        return { ...value, loginId: value.loginId ?? null, roles: canonicalRoles(value.roles ?? []), departmentId: employee?.departmentId ?? null, departmentName: employee ? departmentById.get(employee.departmentId) ?? null : null, teamMemberCount, lastLoginAt: value.lastLoginAt?.toDate?.().toISOString?.() ?? null };
      });
      return s.sendList({ ...result, items });
    });

  app.get('/overview', { config: { perm: 'users.manage', signedIn: true }, schema: { response: s.ok(s.obj({ totalHr: s.out.n, activeHr: s.out.n, totalManagers: s.out.n, activeManagers: s.out.n, inactiveAccounts: s.out.n, assignedDepartments: s.out.n })) } }, async () => {
    const [users, employees] = await Promise.all([col().get(), db().collection('employees').where('archived', '==', false).get()]);
    const departmentByEmployee = new Map(employees.docs.map((d) => [d.id, d.data().departmentId as string | null]));
    const scoped: { role?: Role; employeeId?: string | null; active?: boolean }[] = users.docs.map((d) => {
      const user = d.data();
      return { role: canonicalRoles(user.roles ?? [])[0], employeeId: user.employeeId ?? null, active: Boolean(user.active) };
    });
    const hr = scoped.filter((u) => u.role === 'HR');
    const managers = scoped.filter((u) => u.role === 'MANAGER');
    const assignedDepartments = new Set(scoped.filter((u) => u.role === 'HR' || u.role === 'MANAGER').map((u) => u.employeeId ? departmentByEmployee.get(u.employeeId) : null).filter((id): id is string => Boolean(id)));
    return s.send({ totalHr: hr.length, activeHr: hr.filter((u) => u.active).length, totalManagers: managers.length, activeManagers: managers.filter((u) => u.active).length, inactiveAccounts: [...hr, ...managers].filter((u) => !u.active).length, assignedDepartments: assignedDepartments.size });
  });

  // The account gets a random password nobody sees; the person sets their own through the reset email.
  app.post('/', { config: { perm: 'users.manage' }, schema: { body: s.body({ ...createFields, email: s.email }, ['displayName', 'email', 'roles']), response: s.ok(s.obj({ id: s.out.s, loginId: s.out.s, temporaryPassword: s.out.s })) } }, async (req) => {
    const input = req.body as { displayName: string; email: string; roles: string[]; employeeId?: string | null; active?: boolean; temporaryPassword?: string };
    const b = { ...input, roles: canonicalRoles(input.roles) };
    if (!b.roles.length) throw badRequest('Choose one supported account role.');
    const email = b.email.trim().toLowerCase();
    if (b.roles.length > 1) throw badRequest('Assign one account role.');
    const loginId = await allocateLoginId(b.roles[0]!);
    const temporaryPassword = input.temporaryPassword ?? randomBytes(24).toString('base64url');
    const employeeName = b.employeeId ? await assertEmployeeFree(b.employeeId) : null;
    let uid: string;
    try {
      uid = (await auth().createUser({ email, displayName: b.displayName.trim(), password: temporaryPassword, disabled: b.active === false })).uid;
    } catch (error) {
      if ((error as { code?: string }).code === 'auth/email-already-exists') throw conflict('A login with this email address already exists.');
      throw error;
    }
    try {
      const batch = db().batch();
      batch.create(col().doc(uid), { email, displayName: b.displayName.trim(), searchTokens: searchTokens(b.displayName, email, loginId), loginId, roles: b.roles, mustChangePassword: true, passwordChangeRequiredAt: FieldValue.serverTimestamp(), legacyLimitedCrm: input.roles.includes('sales_exec') && !input.roles.some((r) => ['owner', 'sales_manager'].includes(r)), employeeId: b.employeeId ?? null, employeeName, active: b.active ?? true, sessionsValidAfter: null, ...createdMeta(req.user) });
      audit(batch, req.user, { action: 'create', entity: 'users', entityId: uid, summary: `Created user ${email} with roles ${b.roles.join(', ')}` });
      await batch.commit();
    } catch (error) {
      await auth().deleteUser(uid).catch(() => undefined); // Do not leave a login without a company account.
      throw error;
    }
    return s.send({ id: uid, loginId, temporaryPassword });
  });

  app.patch('/:id', { config: { perm: 'users.manage' }, schema: { params: s.idParams, body: s.patch(fields), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const raw = req.body as { displayName?: string; roles?: string[]; employeeId?: string | null; active?: boolean };
    const b = { ...raw, roles: raw.roles ? canonicalRoles(raw.roles) : undefined };
    if (id === req.user.uid && (b.active === false || (b.roles && !b.roles.includes('ADMIN')))) throw badRequest('You cannot deactivate yourself or remove your own admin role.');
    const employeeName = b.employeeId ? await assertEmployeeFree(b.employeeId, id) : b.employeeId === null ? null : undefined;
    const before = await db().runTransaction(async (tx) => {
      const current = await getRecord('users', id, 'User', tx);
      const currentRoles = canonicalRoles(current.roles ?? []);
      const losesOwner = currentRoles.includes('ADMIN') && current.active && (b.active === false || (b.roles && !b.roles.includes('ADMIN')));
      if (losesOwner) {
        const owners = (await tx.get(col().where('roles', 'array-contains', 'ADMIN'))).docs.filter((d) => d.data().active && d.id !== id);
        const legacyOwners = (await tx.get(col().where('roles', 'array-contains', 'owner'))).docs.filter((d) => d.data().active && d.id !== id);
        if (!owners.length && !legacyOwners.length) throw conflict('The company needs at least one active admin.');
      }
      const data: DocumentData = { ...b, displayName: b.displayName?.trim(), employeeName };
      if (raw.roles) data.legacyLimitedCrm = raw.roles.includes('sales_exec') && !raw.roles.some((r) => ['owner', 'sales_manager'].includes(r));
      if (b.active === false) data.sessionsValidAfter = FieldValue.serverTimestamp();
      tx.update(col().doc(id), { ...data, searchTokens: searchTokens(data.displayName ?? current.displayName, current.email, current.loginId), ...updatedMeta(req.user) });
      const what = [b.roles && `roles set to ${b.roles.join(', ')}`, b.active !== undefined && (b.active ? 'activated' : 'deactivated')].filter(Boolean).join('; ') || 'details updated';
      audit(tx, req.user, { action: b.roles || b.active !== undefined ? 'permission_change' : 'update', entity: 'users', entityId: id, summary: `User ${current.email}: ${what}`, fields: Object.keys(b) });
      return current;
    });
    // Firestore already blocks the account; this also ends Firebase sessions and prevents new sign-ins.
    if (b.active !== undefined && b.active !== before.active) {
      await auth().updateUser(id, { disabled: !b.active });
      if (!b.active) await auth().revokeRefreshTokens(id);
    }
    if (b.displayName && b.displayName.trim() !== before.displayName) {
      const assignedToName = b.displayName.trim();
      await Promise.all([auth().updateUser(id, { displayName: assignedToName }), ...['leads', 'customers', 'contacts', 'deals', 'activities'].map((c) => propagate(c, 'assignedTo', id, { assignedToName }))]);
    }
    await invalidateCrm(id);
    return s.send({ id });
  });

  // For when the reset email does not arrive: the owner can hand over a one-time link directly.
  app.post('/:id/password-link', { config: { perm: 'users.manage' }, schema: { params: s.idParams, response: s.ok(s.obj({ link: s.out.s })) } }, async (req) => {
    const { id } = req.params as { id: string };
    const user = await getRecord('users', id, 'User');
    if (!user.active) throw conflict('Activate this user first.');
    const link = await auth().generatePasswordResetLink(user.email);
    const batch = db().batch();
    audit(batch, req.user, { action: 'password_link', entity: 'users', entityId: id, summary: `Created a password setup link for ${user.email}` });
    await batch.commit();
    return s.send({ link });
  });
}
