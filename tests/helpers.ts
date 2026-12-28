import type { FastifyInstance, InjectOptions } from 'fastify';
import { FieldValue } from 'firebase-admin/firestore';
import type { LegacyRole, Role } from '../src/config/constants.js';

/** Each test file uses its own emulator project, so files are isolated and can run in parallel. Call before importing src. */
export function useProject(name: string): void {
  process.env.FIREBASE_PROJECT_ID = `demo-test-${name}-${process.pid}`;
  process.env.FIRESTORE_EMULATOR_HOST ??= '127.0.0.1:8080';
  process.env.FIREBASE_AUTH_EMULATOR_HOST ??= '127.0.0.1:9099';
  process.env.CORS_ORIGINS = 'http://localhost:3000';
}

/**
 * The Auth emulator accepts unsigned ID tokens, which lets every file keep its own project.
 * Real password sign-in is covered by the browser check, not here.
 */
export function tokenFor(uid: string): string {
  const now = Math.floor(Date.now() / 1000), project = process.env.FIREBASE_PROJECT_ID;
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none', typ: 'JWT' })}.${part({ iss: `https://securetoken.google.com/${project}`, aud: project, auth_time: now, iat: now, exp: now + 3600, sub: uid, user_id: uid, firebase: { identities: {}, sign_in_provider: 'password' } })}.`;
}

export interface Session { uid: string; call: Call }
export type Call = (method: InjectOptions['method'], url: string, payload?: object) => Promise<{ status: number; body: any; text: string; headers: Record<string, unknown> }>;

export function caller(app: FastifyInstance, token?: string): Call {
  return async (method, url, payload) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
    let body: unknown;
    try { body = res.json(); } catch { body = undefined; }
    return { status: res.statusCode, body, text: res.body, headers: res.headers };
  };
}

export async function makeUser(app: FastifyInstance, name: string, roles: (Role | LegacyRole)[], employeeId: string | null = null): Promise<Session> {
  const { auth, db } = await import('../src/config/firebase.js');
  const email = `${name.toLowerCase()}@example.test`;
  const { uid } = await auth().createUser({ email, displayName: name });
  await db().collection('users').doc(uid).set({ email, displayName: name, roles, employeeId, employeeName: null, active: true, sessionsValidAfter: null, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
  return { uid, call: caller(app, tokenFor(uid)) };
}

/** 'YYYY-MM-DD' n days from today in the test company timezone. */
export function day(offset = 0, timeZone = 'Asia/Kolkata'): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
}
