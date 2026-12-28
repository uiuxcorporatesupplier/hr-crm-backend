import { Redis } from '@upstash/redis';
import { env } from './env.js';

const TIMEOUT_MS = 1500;
const COOLDOWN_MS = 15_000;

let client: Redis | null | undefined;
let unavailableUntil = 0;

function redis(): Redis | null {
  if (client === undefined) {
    client = env.redis.url && env.redis.token ? new Redis({ url: env.redis.url, token: env.redis.token, retry: { retries: 0 }, enableTelemetry: false }) : null;
  }
  return client;
}

/**
 * Runs a Redis operation and returns `undefined` when Redis is not configured, slow or failing.
 * After a failure Redis is skipped briefly so an outage does not slow down every request.
 */
export async function tryRedis<T>(operation: (r: Redis) => Promise<T>): Promise<T | undefined> {
  const r = redis();
  if (!r || Date.now() < unavailableUntil) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation(r),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Redis timeout')), TIMEOUT_MS); }),
    ]);
  } catch {
    unavailableUntil = Date.now() + COOLDOWN_MS;
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
