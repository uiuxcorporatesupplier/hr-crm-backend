import type { Permission } from '../config/constants.js';
import type { CurrentUser } from '../types/index.js';
import { conflict, forbidden, notFound } from '../utils/errors.js';
import type { Where } from '../utils/lists.js';

export const can = (user: CurrentUser, permission: Permission) => user.permissions.has(permission);
export function requirePermission(user: CurrentUser, permission: Permission): void { if (!can(user, permission)) throw forbidden(); }

/** The employee record linked to the signed-in user, for self-service actions. */
export function ownEmployeeId(user: CurrentUser): string {
  if (!user.employeeId) throw conflict('Your account is not linked to an employee profile. Ask the company owner to link it.');
  return user.employeeId;
}

/** Employee id a self-service query may read: managers can name anyone (or nobody = all), others only themselves. */
export function employeeScope(user: CurrentUser, manage: Permission, requested?: string): string | undefined {
  if (can(user, manage)) return requested;
  const own = ownEmployeeId(user);
  if (requested && requested !== own) throw forbidden();
  return own;
}

export const crmScope = (user: CurrentUser): Where[] => (can(user, 'crm.all') ? [] : [['assignedTo', '==', user.uid]]);

/** Out-of-scope records answer 404 so their existence is not revealed. */
export function assertCrmAccess(user: CurrentUser, record: { assignedTo?: string | null }, label: string): void {
  if (!can(user, 'crm.all') && record.assignedTo !== user.uid) throw notFound(label);
}
