import type { DocumentData, Query, WhereFilterOp } from 'firebase-admin/firestore';
import { Timestamp } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { normalizeRole, type Role } from '../config/constants.js';
import { LISTS, type ListName, type ListSpec } from '../config/lists.js';
import { dateToTs } from './dates.js';
import { badRequest } from './errors.js';
import { toRecord } from './records.js';
import { normalizeSearch } from './search.js';

export type ListQuery = Record<string, string | undefined>;
export type Where = [field: string, op: WhereFilterOp, value: unknown];
export interface ListResult { items: DocumentData[]; meta: { total: number; nextCursor: string | null; limit: number } }

const DEFAULT_LIMIT = 20;
const EXPORT_MAX = 10_000;

export function listQuerySchema(name: ListName, extra: Record<string, object> = {}) {
  const spec: ListSpec = LISTS[name];
  const properties: Record<string, object> = {
    limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' },
    cursor: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
    sort: { type: 'string', enum: spec.sorts },
    ...extra,
  };
  for (const f of spec.filters) properties[f] ??= spec.booleans?.includes(f) ? { type: 'string', enum: ['true', 'false'] } : { type: 'string', minLength: 1, maxLength: 128 };
  if (spec.search) properties.search = { type: 'string', maxLength: 100 };
  if (spec.archivable) properties.archived = { type: 'string', enum: ['true', 'false'] };
  if (spec.range) { properties.from = { type: 'string', format: 'date' }; properties.to = { type: 'string', format: 'date' }; }
  return { type: 'object', additionalProperties: false, properties };
}

/** `scope` conditions come from the server (record-level access) and always win over client filters on the same field. */
function build(spec: ListSpec, q: ListQuery, scope: Where[]): Query {
  let query: Query = db().collection(spec.collection);
  const scoped = new Set(scope.map(([field]) => field));
  if (spec.archivable) query = query.where('archived', '==', q.archived === 'true');
  for (const [field, op, value] of scope) query = query.where(field, op, value);
  for (const f of spec.filters) {
    const value = q[f];
    if (spec.collection === 'users' && f === 'role' && value) {
      const role = normalizeRole(value);
      if (!role) throw badRequest('Unknown account role.');
      const stored: Record<Role, string[]> = { ADMIN: ['ADMIN', 'owner'], HR: ['HR', 'hr_admin'], MANAGER: ['MANAGER', 'sales_manager', 'sales_exec'], EMPLOYEE: ['EMPLOYEE', 'employee'] };
      query = query.where('roles', 'array-contains-any', stored[role]);
      continue;
    }
    if (value !== undefined && !scoped.has(f)) query = query.where(f, '==', spec.booleans?.includes(f) ? value === 'true' : value);
  }
  const term = spec.search && q.search ? normalizeSearch(q.search) : '';
  if (term) query = query.where('searchTokens', 'array-contains', term);
  if (spec.range) {
    if (q.from) query = query.where(spec.range, '>=', dateToTs(q.from));
    if (q.to) query = query.where(spec.range, '<', Timestamp.fromMillis(dateToTs(q.to).toMillis() + 86_400_000));
  }
  return query;
}

function sorted(query: Query, spec: ListSpec, sort?: string): Query {
  const [field, dir] = (sort ?? spec.sorts[0]!).split(':') as [string, 'asc' | 'desc'];
  return query.orderBy(field, dir);
}

export async function runList(name: ListName, q: ListQuery, scope: Where[] = []): Promise<ListResult> {
  const spec: ListSpec = LISTS[name];
  const limit = Number(q.limit ?? DEFAULT_LIMIT);
  const base = build(spec, q, scope);
  let page = sorted(base, spec, q.sort).limit(limit + 1);
  if (q.cursor) {
    const cursor = await db().collection(spec.collection).doc(q.cursor).get();
    if (!cursor.exists) throw badRequest('This page is no longer available. Go back to the first page.');
    page = page.startAfter(cursor);
  }
  const [snap, count] = await Promise.all([page.get(), base.count().get()]);
  const docs = snap.docs.slice(0, limit);
  return {
    items: docs.map(toRecord),
    meta: { total: count.data().count, limit, nextCursor: snap.docs.length > limit ? docs.at(-1)!.id : null },
  };
}

export async function listForExport(name: ListName, q: ListQuery, scope: Where[] = []): Promise<DocumentData[]> {
  const spec: ListSpec = LISTS[name];
  const snap = await sorted(build(spec, q, scope), spec, q.sort).limit(EXPORT_MAX + 1).get();
  if (snap.size > EXPORT_MAX) throw badRequest(`This export has more than ${EXPORT_MAX} rows. Narrow the filters and try again.`);
  return snap.docs.map(toRecord);
}
