import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useProject } from './helpers.js';

useProject('setup');
const { db } = await import('../src/config/firebase.js');
const { setupOwner } = await import('../scripts/lib/owner.js');

test('owner setup creates one owner, a company profile and a one-time link', async () => {
  const input = { email: 'First@Example.test', name: 'First Owner', company: 'Acme', timezone: 'Asia/Kolkata', currency: 'INR' };
  await assert.rejects(setupOwner({ ...input, timezone: 'Mars/Base' }), /timezone/);
  const { link, uid } = await setupOwner(input);
  assert.match(link, /oobCode/);
  assert.deepEqual((await db().collection('users').doc(uid).get()).data()!.roles, ['ADMIN']);
  await assert.rejects(setupOwner({ ...input, email: 'second@example.test' }), /already exists/);
});

// The emulator applies firestore.rules to the project it was started with.
test('Firestore rules deny every direct client read and write', async () => {
  const base = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${process.env.RULES_PROJECT ?? 'demo-company'}/databases/(default)/documents`;
  assert.equal((await fetch(`${base}/employees`)).status, 403);
  assert.equal((await fetch(`${base}/leads?documentId=x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"fields":{}}' })).status, 403);
});
