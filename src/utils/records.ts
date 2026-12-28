import { FieldValue, Timestamp, type DocumentData, type DocumentSnapshot, type Transaction, type WriteBatch } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import type { CurrentUser } from '../types/index.js';
import { dateToTs, tsToDate } from './dates.js';
import { ApiError, notFound } from './errors.js';

/** Naming convention used across every schema: `*Date`/`date` are calendar dates, `*At` are instants. */
const isDateField = (key: string) => key === 'date' || key.endsWith('Date');
const isInstantField = (key: string) => key.endsWith('At');

/** Request body -> Firestore data: trims text, turns blanks into null and dates into Timestamps. */
export function encode(input: object): DocumentData {
  const out: DocumentData = {};
  for (const [key, raw] of Object.entries(input)) {
    const value = typeof raw === 'string' ? raw.trim() || null : raw;
    if (typeof value === 'string' && isDateField(key)) out[key] = dateToTs(value);
    else if (typeof value === 'string' && isInstantField(key)) out[key] = Timestamp.fromDate(new Date(value));
    else out[key] = value;
  }
  return out;
}

/** Firestore data -> API JSON. Response schemas then decide which fields leave the server. */
export function decode(data: DocumentData): DocumentData {
  const out: DocumentData = {};
  for (const [key, value] of Object.entries(data)) {
    out[key] = value instanceof Timestamp ? (isDateField(key) ? tsToDate(value) : value.toDate().toISOString()) : value;
  }
  return out;
}

export const toRecord = (snap: DocumentSnapshot): DocumentData => ({ id: snap.id, ...decode(snap.data() ?? {}) });

export async function getRecord(collection: string, id: string, label: string, tx?: Transaction): Promise<DocumentData> {
  const ref = db().collection(collection).doc(id);
  const snap = tx ? await tx.get(ref) : await ref.get();
  if (!snap.exists) throw notFound(label);
  return toRecord(snap);
}

export const createdMeta = (user: Pick<CurrentUser, 'uid'>) => ({
  createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(), createdBy: user.uid, updatedBy: user.uid,
});
export const updatedMeta = (user: Pick<CurrentUser, 'uid'>) => ({ updatedAt: FieldValue.serverTimestamp(), updatedBy: user.uid });

export type Writer = Transaction | WriteBatch;

export interface AuditEntry { action: string; entity: string; entityId: string; summary: string; fields?: string[] }

/** Audit entries record which fields changed, never their values, so salaries and notes cannot leak into the log. */
export function audit(writer: Writer, user: Pick<CurrentUser, 'uid' | 'displayName'>, entry: AuditEntry): void {
  (writer as WriteBatch).create(db().collection('auditLogs').doc(), {
    ...entry, fields: entry.fields ?? [], actorId: user.uid, actorName: user.displayName, createdAt: FieldValue.serverTimestamp(),
  });
}

export function notify(writer: Writer, userIds: (string | null | undefined)[], message: { title: string; body: string; link: string }): void {
  for (const userId of new Set(userIds)) {
    if (!userId) continue;
    (writer as WriteBatch).create(db().collection('notifications').doc(), { ...message, userId, readAt: null, createdAt: FieldValue.serverTimestamp() });
  }
}

/** Allocates the next human-readable code, e.g. EMP-0007. Read phase now; call the returned function to write. */
export async function nextCode(tx: Transaction, prefix: 'EMP' | 'LEAD' | 'CUST'): Promise<{ code: string; commit: () => void }> {
  const ref = db().collection('settings').doc('counters');
  const current = ((await tx.get(ref)).data()?.[prefix] as number | undefined) ?? 0;
  const next = current + 1;
  return { code: `${prefix}-${String(next).padStart(4, '0')}`, commit: () => { tx.set(ref, { [prefix]: next }, { merge: true }); } };
}

/** Copies a renamed value into the records that display it. */
export async function propagate(collection: string, field: string, id: string, patch: DocumentData): Promise<void> {
  const snap = await db().collection(collection).where(field, '==', id).select().get();
  if (snap.empty) return;
  const writer = db().bulkWriter();
  for (const doc of snap.docs) void writer.update(doc.ref, patch);
  await writer.close();
}

/** Firestore reports contention/duplicate creates with gRPC codes; map the duplicate to a readable conflict. */
export async function createOrConflict<T>(work: Promise<T>, message: string): Promise<T> {
  try { return await work; } catch (error) {
    if ((error as { code?: unknown }).code === 6) throw new ApiError(409, 'CONFLICT', message);
    throw error;
  }
}
