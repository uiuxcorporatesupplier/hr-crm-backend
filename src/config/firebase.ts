import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { assertEnv, env } from './env.js';

let firestore: Firestore | undefined;

function init(): void {
  if (getApps().length) return;
  assertEnv();
  const { projectId, clientEmail, privateKey, usesEmulator } = env.firebase;
  if (usesEmulator) initializeApp({ projectId });
  else if (clientEmail && privateKey) initializeApp({ projectId, credential: cert({ projectId, clientEmail, privateKey }) });
  else initializeApp({ projectId, credential: applicationDefault() });
}

export function db(): Firestore {
  if (!firestore) {
    init();
    firestore = getFirestore();
    firestore.settings({ ignoreUndefinedProperties: true });
  }
  return firestore;
}

export function auth(): Auth {
  init();
  return getAuth();
}
