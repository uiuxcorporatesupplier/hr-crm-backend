import type { FastifyInstance } from 'fastify';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../../config/firebase.js';
import { auth } from '../../config/firebase.js';
import { env } from '../../config/env.js';
import { limitByIp } from '../../middleware/rateLimit.js';
import { ApiError, unauthorized } from '../../utils/errors.js';
import { normalizeRole } from '../../config/constants.js';
import { audit, updatedMeta } from '../../utils/records.js';
import { getSettings } from '../settings/service.js';
import * as s from '../../utils/schema.js';
import { settingsOutput } from '../settings/settings.js';

const option = s.obj({ id: s.out.s, name: s.out.s, archived: s.out.b });

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post('/login-id', { config: { public: true }, schema: {
    body: s.body({ loginId: { type: 'string', minLength: 6, maxLength: 16, pattern: '^[A-Za-z]+-[0-9]{4,}$' }, password: { type: 'string', minLength: 8, maxLength: 128 } }, ['loginId', 'password']),
    response: s.ok(s.obj({ customToken: s.out.s })),
  } }, async (req, reply) => {
    // Counted apart from other requests: an office shares one address, so normal use must not block sign-in.
    limitByIp(req.ip, reply, 20, 'login');
    const { loginId, password } = req.body as { loginId: string; password: string };
    const matches = await db().collection('users').where('loginId', '==', loginId.trim().toUpperCase()).limit(2).get();
    if (matches.size !== 1) throw unauthorized('The login ID or password is incorrect.');
    const account = matches.docs[0]!;
    const user = account.data();
    if (!user.active || !user.email) throw unauthorized('The login ID or password is incorrect.');
    const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
    const url = host
      ? `http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`
      : `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(env.firebase.webApiKey ?? '')}`;
    let response: Response;
    try {
      response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: user.email, password, returnSecureToken: true }) });
    } catch { throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Sign-in is temporarily unavailable. Please try again.'); }
    const result = await response.json().catch(() => null) as { localId?: string } | null;
    if (!response.ok || result?.localId !== account.id) throw unauthorized('The login ID or password is incorrect.');
    await db().collection('users').doc(account.id).update({ lastLoginAt: FieldValue.serverTimestamp() });
    const auditUser = { uid: account.id, displayName: user.displayName as string };
    const role = (Array.isArray(user.roles) ? user.roles : []).map((r: string) => normalizeRole(r)).filter(Boolean)[0] ?? 'EMPLOYEE';
    await db().collection('auditLogs').add({ action: 'login', entity: 'auth', entityId: account.id, summary: 'Signed in successfully', fields: [], actorId: auditUser.uid, actorName: auditUser.displayName, actorRole: role, result: 'success', createdAt: FieldValue.serverTimestamp() });
    return s.send({ customToken: await auth().createCustomToken(account.id) });
  });

  // Everything the app shell needs after sign-in, in one request.
  app.get('/me', {
    config: { signedIn: true, passwordSetup: true },
    schema: {
      response: s.ok(s.obj({
        user: s.obj({ uid: s.out.s, email: s.out.s, displayName: s.out.s, loginId: s.out.ns, mustChangePassword: s.out.b, roles: s.out.strings, permissions: s.out.strings, employeeId: s.out.ns }) as never,
        settings: settingsOutput as never, logo: s.out.ns, departments: s.arr(option) as never, designations: s.arr(option) as never,
      })),
    },
  }, async (req) => {
    const [settings, branding, departments, designations] = await Promise.all([
      getSettings(), db().collection('settings').doc('branding').get(), db().collection('departments').orderBy('name').get(), db().collection('designations').orderBy('name').get(),
    ]);
    const options = (snap: typeof departments) => snap.docs.map((d) => ({ id: d.id, name: d.data().name, archived: Boolean(d.data().archivedAt) }));
    return s.send({ user: { ...req.user, permissions: [...req.user.permissions] }, settings, logo: branding.data()?.logo ?? null, departments: options(departments), designations: options(designations) });
  });

  app.post('/complete-password-change', { config: { signedIn: true, passwordSetup: true }, schema: { body: s.body({}, []), response: s.ok(s.obj({ completed: s.out.b })) } }, async (req) => {
    const account = await db().collection('users').doc(req.user.uid).get();
    const data = account.data();
    if (!data?.mustChangePassword) return s.send({ completed: true });
    const requiredAt = data.passwordChangeRequiredAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
    const passwordUpdatedAt = Date.parse((await auth().getUser(req.user.uid)).tokensValidAfterTime ?? '');
    if (!Number.isFinite(passwordUpdatedAt) || passwordUpdatedAt <= requiredAt) throw new ApiError(409, 'PASSWORD_CHANGE_REQUIRED', 'Set a new password before continuing.');
    const batch = db().batch();
    batch.update(db().collection('users').doc(req.user.uid), { mustChangePassword: false, passwordChangeRequiredAt: FieldValue.delete(), ...updatedMeta(req.user) });
    audit(batch, req.user, { action: 'password_change', entity: 'users', entityId: req.user.uid, summary: 'Completed first login password change' });
    await batch.commit();
    return s.send({ completed: true });
  });
}
