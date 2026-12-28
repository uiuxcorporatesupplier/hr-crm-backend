import { randomBytes } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { auth, db } from '../../src/config/firebase.js';
import { DEFAULT_SETTINGS } from '../../src/modules/settings/service.js';
import { isTimeZone } from '../../src/utils/dates.js';

export interface OwnerInput { email: string; name: string; company: string; timezone: string; currency: string }

/** Creates the first owner and company profile. Returns a one-time link; no password is ever chosen, printed or stored. */
export async function setupOwner(input: OwnerInput): Promise<{ uid: string; link: string }> {
  if (!isTimeZone(input.timezone)) throw new Error(`"${input.timezone}" is not a valid timezone (example: Asia/Kolkata).`);
  if (!Intl.supportedValuesOf('currency').includes(input.currency)) throw new Error(`"${input.currency}" is not a valid currency code (example: INR).`);
  const owners = await db().collection('users').where('roles', 'array-contains-any', ['ADMIN', 'owner']).limit(1).get();
  if (!owners.empty) throw new Error('An owner already exists. Create further users from Settings > Users.');

  const email = input.email.trim().toLowerCase();
  const existing = await auth().getUserByEmail(email).catch((e: { code?: string }) => { if (e.code === 'auth/user-not-found') return null; throw e; });
  // A pre-existing login could have been self-registered by someone else, so its password is always replaced.
  const password = randomBytes(32).toString('base64url');
  const user = existing ? await auth().updateUser(existing.uid, { password, displayName: input.name, disabled: false }) : await auth().createUser({ email, displayName: input.name, password });
  if (existing) await auth().revokeRefreshTokens(user.uid);

  const meta = { createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(), createdBy: 'setup', updatedBy: 'setup' };
  const batch = db().batch();
  batch.create(db().collection('users').doc(user.uid), { email, displayName: input.name, roles: ['ADMIN'], employeeId: null, employeeName: null, active: true, sessionsValidAfter: null, ...meta });
  batch.set(db().collection('settings').doc('company'), { ...DEFAULT_SETTINGS, companyName: input.company, timezone: input.timezone, currency: input.currency, ...meta }, { merge: true });
  batch.create(db().collection('auditLogs').doc(), { action: 'create', entity: 'users', entityId: user.uid, summary: `Created owner ${email} with the setup script`, fields: [], actorId: 'setup', actorName: 'Setup script', createdAt: FieldValue.serverTimestamp() });
  await batch.commit();
  return { uid: user.uid, link: await auth().generatePasswordResetLink(email) };
}
