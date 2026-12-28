/** Backup format: one JSON-lines file per collection plus a manifest with counts and SHA-256 checksums. */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Timestamp } from 'firebase-admin/firestore';
import { COLLECTIONS } from '../../src/config/constants.js';
import { auth, db } from '../../src/config/firebase.js';

interface Manifest { version: 1; createdAt: string; projectId: string; collections: Record<string, { count: number; sha256: string }> }

/** Timestamps are tagged so they come back as Timestamps with full precision. */
export function pack(value: unknown): unknown {
  if (value instanceof Timestamp) return { $ts: [value.seconds, value.nanoseconds] };
  if (Array.isArray(value)) return value.map(pack);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pack(v)]));
  return value;
}
export function unpack(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unpack);
  if (value && typeof value === 'object') {
    const ts = (value as { $ts?: [number, number] }).$ts;
    if (ts) return new Timestamp(ts[0], ts[1]);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unpack(v)]));
  }
  return value;
}
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export async function createBackup(root: string): Promise<{ dir: string; manifest: Manifest }> {
  const createdAt = new Date().toISOString();
  const dir = path.join(root, `backup-${createdAt.replace(/[:.]/g, '-')}`);
  await mkdir(dir, { recursive: true });
  const manifest: Manifest = { version: 1, createdAt, projectId: process.env.FIREBASE_PROJECT_ID ?? '', collections: {} };
  for (const name of COLLECTIONS) {
    const snap = await db().collection(name).get();
    const text = snap.docs.map((d) => `${JSON.stringify({ id: d.id, data: pack(d.data()) })}\n`).join('');
    await writeFile(path.join(dir, `${name}.jsonl`), text, { mode: 0o600 });
    manifest.collections[name] = { count: snap.size, sha256: sha256(text) };
  }
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return { dir, manifest };
}

export async function readBackup(dir: string) {
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  if (manifest.version !== 1) throw new Error('Unsupported backup version.');
  const collections = new Map<string, { id: string; data: FirebaseFirestore.DocumentData }[]>();
  for (const [name, info] of Object.entries(manifest.collections)) {
    if (!(COLLECTIONS as readonly string[]).includes(name)) throw new Error(`Unknown collection "${name}" in backup.`);
    const text = await readFile(path.join(dir, `${name}.jsonl`), 'utf8');
    if (sha256(text) !== info.sha256) throw new Error(`${name}.jsonl does not match its checksum. The backup is damaged or was edited.`);
    const docs = text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { id: string; data: unknown }).map((d) => ({ id: d.id, data: unpack(d.data) as FirebaseFirestore.DocumentData }));
    if (docs.length !== info.count) throw new Error(`${name}.jsonl has ${docs.length} records but the manifest says ${info.count}.`);
    collections.set(name, docs);
  }
  return { manifest, collections };
}

/** Writes backed-up documents by id. Never deletes; refuses a non-empty database unless `overwrite` is set. */
export async function restoreBackup(dir: string, options: { overwrite?: boolean; recreateLogins?: boolean } = {}): Promise<{ documents: number; logins: number }> {
  const { collections } = await readBackup(dir); // Everything is verified before the first write.
  if (!options.overwrite) {
    for (const name of COLLECTIONS) {
      if (!(await db().collection(name).limit(1).get()).empty) throw new Error(`Collection "${name}" already has data. Restore into an empty project, or pass --overwrite to replace documents that have the same id.`);
    }
  }
  const writer = db().bulkWriter();
  const failures: unknown[] = [];
  let documents = 0;
  for (const [name, docs] of collections) {
    for (const doc of docs) { writer.set(db().collection(name).doc(doc.id), doc.data).catch((e) => failures.push(e)); documents++; }
  }
  await writer.close();
  if (failures.length) throw new Error(`${failures.length} documents could not be written: ${String(failures[0])}`);

  let logins = 0;
  if (options.recreateLogins) {
    for (const user of collections.get('users') ?? []) {
      const exists = await auth().getUser(user.id).then(() => true, (e: { code?: string }) => { if (e.code === 'auth/user-not-found') return false; throw e; });
      if (exists) continue;
      await auth().createUser({ uid: user.id, email: user.data.email, displayName: user.data.displayName, disabled: !user.data.active, password: randomBytes(32).toString('base64url') });
      logins++;
    }
  }
  return { documents, logins };
}
