import type { DocumentData } from 'firebase-admin/firestore';
import { normalizeRole, ROLE_PERMISSIONS } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { assertCrmAccess, can } from '../../middleware/access.js';
import type { CurrentUser } from '../../types/index.js';
import { badRequest, forbidden } from '../../utils/errors.js';
import { getRecord } from '../../utils/records.js';

export interface Assignee { assignedTo: string; assignedToName: string }

/** Sales executives always own what they create; managers may assign to any active CRM user. */
export async function resolveAssignee(user: CurrentUser, requested?: string | null): Promise<Assignee> {
  if (!requested || requested === user.uid) return { assignedTo: user.uid, assignedToName: user.displayName };
  if (!can(user, 'crm.all')) throw forbidden('You cannot assign records to other people.');
  const data = (await db().collection('users').doc(requested).get()).data();
  const hasCrm = Array.isArray(data?.roles) && data.roles.some((r: unknown) => {
    if (typeof r !== 'string') return false;
    const role = normalizeRole(r);
    return role !== null && ROLE_PERMISSIONS[role].includes('crm.access');
  });
  if (!data?.active || !hasCrm) throw badRequest('Choose an active user with CRM access.');
  return { assignedTo: requested, assignedToName: data.displayName };
}

/** Loads a CRM record the user is allowed to work with. */
export async function getOwned(user: CurrentUser, collection: 'leads' | 'customers' | 'contacts' | 'deals' | 'activities', id: string, label: string): Promise<DocumentData> {
  const record = await getRecord(collection, id, label);
  assertCrmAccess(user, record, label);
  return record;
}
