import { buildApp } from './app.js';
import { assertEnv, env } from './config/env.js';

assertEnv();
const app = await buildApp();
await app.listen({ port: env.port, host: env.host });

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void app.close().then(() => process.exit(0)); });
