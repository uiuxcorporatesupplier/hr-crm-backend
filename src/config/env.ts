const read = (name: string): string | undefined => process.env[name]?.trim() || undefined;

export const env = {
  isProduction: read('NODE_ENV') === 'production',
  port: Number(read('PORT') ?? 4000),
  // Render sets RENDER=true and can only reach a server that listens on every address, so a copied local HOST is ignored there.
  host: read('RENDER') === 'true' ? '0.0.0.0' : read('HOST') ?? '127.0.0.1',
  corsOrigins: (read('CORS_ORIGINS') ?? 'http://localhost:3000').split(',').map((o) => o.trim()).filter(Boolean),
  trustProxy: read('TRUST_PROXY') === 'true',
  firebase: {
    projectId: read('FIREBASE_PROJECT_ID'),
    webApiKey: read('FIREBASE_WEB_API_KEY'),
    clientEmail: read('FIREBASE_CLIENT_EMAIL'),
    // Hosting dashboards usually store the key on one line with literal \n sequences.
    privateKey: read('FIREBASE_PRIVATE_KEY')?.replace(/\\n/g, '\n'),
    usesEmulator: Boolean(read('FIRESTORE_EMULATOR_HOST') || read('FIREBASE_AUTH_EMULATOR_HOST')),
  },
  redis: { url: read('UPSTASH_REDIS_REST_URL'), token: read('UPSTASH_REDIS_REST_TOKEN') },
};

export function assertEnv(): void {
  if (!env.firebase.projectId) throw new Error('FIREBASE_PROJECT_ID is not set. Copy .env.example to .env and fill it in.');
  if (!env.firebase.usesEmulator && !env.firebase.webApiKey) throw new Error('FIREBASE_WEB_API_KEY is required for ID-based Firebase sign-in.');
  if (env.isProduction && env.firebase.usesEmulator) throw new Error('Firebase emulator variables must not be set in production.');
  if (env.isProduction && env.corsOrigins.some((o) => !o.startsWith('https://'))) {
    throw new Error('CORS_ORIGINS must contain only https:// origins in production.');
  }
}
