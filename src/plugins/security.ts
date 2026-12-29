import type { FastifyInstance } from 'fastify';
import { normalizeRole, ROLE_PERMISSIONS, type Role } from '../config/constants.js';
import { auth, db } from '../config/firebase.js';
import { limitByIp, limitByUser } from '../middleware/rateLimit.js';
import type { CurrentUser } from '../types/index.js';
import { ApiError, forbidden, unauthorized } from '../utils/errors.js';

/** Verifies the Firebase ID token, then the company account behind it. Roles always come from Firestore, never from the client. */
async function authenticate(header: string | undefined): Promise<CurrentUser> {
  if (!header?.startsWith('Bearer ')) throw unauthorized();
  const disabled = () => new ApiError(403, 'ACCOUNT_DISABLED', 'Your account has been deactivated. Contact the company owner.');
  let token;
  try { token = await auth().verifyIdToken(header.slice(7)); } catch (error) {
    if ((error as { code?: string }).code === 'auth/user-disabled') throw disabled();
    throw unauthorized('Your session has expired. Please sign in again.');
  }
  const data = (await db().collection('users').doc(token.uid).get()).data();
  if (!data) throw new ApiError(403, 'NO_ACCOUNT', 'This login has no company account. Contact the company owner.');
  if (!data.active) throw disabled();
  // Rejects tokens issued before the account was last deactivated, even if they have not expired yet.
  if (data.sessionsValidAfter && token.auth_time < Math.floor(data.sessionsValidAfter.toMillis() / 1000)) throw unauthorized('Your session was ended. Please sign in again.');
  const storedRoles = Array.isArray(data.roles) ? data.roles.filter((r): r is string => typeof r === 'string') : [];
  const roles = [...new Set(storedRoles.map(normalizeRole).filter((r): r is Role => r !== null))];
  const limitedSales = data.legacyLimitedCrm === true || (storedRoles.includes('sales_exec') && !storedRoles.includes('sales_manager') && !storedRoles.includes('owner'));
  const permissions = new Set(roles.flatMap((r) => (limitedSales && r === 'MANAGER' ? [] : ROLE_PERMISSIONS[r])));
  // Preserve the existing limited sales-executive access profile while normalizing the visible role.
  if (limitedSales) permissions.add('crm.access');
  return {
    uid: token.uid, email: data.email, displayName: data.displayName, loginId: data.loginId ?? null, mustChangePassword: Boolean(data.mustChangePassword), roles, employeeId: data.employeeId ?? null,
    permissions,
  };
}

export function registerSecurity(app: FastifyInstance): void {
  app.decorateRequest('user', null as never);

  // A route that forgets to declare its access rule stops the server from starting.
  app.addHook('onRoute', (route) => {
    const c = route.config;
    if (route.method !== 'OPTIONS' && route.url !== '*' && !c?.public && !c?.signedIn && !c?.perm) throw new Error(`${String(route.method)} ${route.url} has no access rule`);
  });

  app.addHook('onRequest', async (req, reply) => {
    limitByIp(req.ip, reply);
    if (req.is404) return;
    const { public: isPublic, perm, export: isExport, passwordSetup } = req.routeOptions.config;
    if (isPublic) return;
    req.user = await authenticate(req.headers.authorization);
    if (req.user.mustChangePassword && !passwordSetup) throw new ApiError(403, 'PASSWORD_CHANGE_REQUIRED', 'Change your temporary password before using the workspace.');
    await limitByUser(req.user.uid, reply, isExport ? 'export' : 'api');
    if (perm && ![perm].flat().some((p) => req.user.permissions.has(p))) throw forbidden();
  });
}
