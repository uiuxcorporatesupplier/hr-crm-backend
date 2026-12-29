const SEED_ID = 'abior-dev-v2';
if (process.env.NODE_ENV === 'production' || !process.env.FIREBASE_PROJECT_ID?.startsWith('demo-') || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') || !/^127\.0\.0\.1:\d+$/.test(process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '')) {
  throw new Error('Seed reset is limited to a demo Firebase project with both loopback emulators.');
}
if (process.env.SEED_RESET_CONFIRM !== SEED_ID) throw new Error(`Set SEED_RESET_CONFIRM=${SEED_ID} to confirm deletion of only this seed set.`);
const { auth, db } = await import('../src/config/firebase.js');
const { COLLECTIONS } = await import('../src/config/constants.js');
const accountIds: string[] = [];
for (const collection of COLLECTIONS) {
  const query = db().collection(collection).where('seedId', '==', SEED_ID);
  const docs = (await query.select().get()).docs;
  if (collection === 'users') accountIds.push(...docs.map((doc) => doc.id));
  for (let index = 0; index < docs.length; index += 450) {
    const batch = db().batch();
    for (const doc of docs.slice(index, index + 450)) batch.delete(doc.ref);
    await batch.commit();
  }
}
for (const uid of accountIds) await auth().deleteUser(uid).catch((error: unknown) => {
  if ((error as { code?: string }).code !== 'auth/user-not-found') throw error;
});
console.log(JSON.stringify({ environment: process.env.FIREBASE_PROJECT_ID, seedId: SEED_ID, deletedSeedDocuments: true, deletedAuthenticationAccounts: accountIds.length, preservedNonSeedDocuments: true }));
