import type { FastifyReply } from 'fastify';
import { tryRedis } from '../config/redis.js';
import { ApiError } from '../utils/errors.js';

const WINDOW_SECONDS = 60;
const local = new Map<string, { count: number; resetAt: number }>();

function countLocally(key: string): number {
  const now = Date.now();
  if (local.size > 10_000) for (const [k, v] of local) if (v.resetAt <= now) local.delete(k);
  const entry = local.get(key);
  if (!entry || entry.resetAt <= now) { local.set(key, { count: 1, resetAt: now + WINDOW_SECONDS * 1000 }); return 1; }
  return ++entry.count;
}

function reject(reply: FastifyReply): never {
  void reply.header('retry-after', WINDOW_SECONDS);
  throw new ApiError(429, 'RATE_LIMITED', 'Too many requests. Please wait a minute and try again.');
}

/** Runs before token verification, so it is in-process: an unauthenticated flood must not spend Redis or Firebase quota. */
export function limitByIp(ip: string, reply: FastifyReply, max = 600, bucket = 'api'): void {
  if (countLocally(`ip:${bucket}:${ip}`) > max) reject(reply);
}

/** Shared across instances through Redis. If Redis is down the limit is still enforced in-process, never skipped. */
export async function limitByUser(uid: string, reply: FastifyReply, bucket: 'api' | 'export'): Promise<void> {
  const max = bucket === 'export' ? 15 : 300;
  const window = Math.floor(Date.now() / 1000 / WINDOW_SECONDS);
  const key = `rate-limit:${uid}:${bucket}:${window}`;
  const shared = await tryRedis(async (r) => {
    const [count] = await r.pipeline().incr(key).expire(key, WINDOW_SECONDS * 2).exec<[number, number]>();
    return count;
  });
  if ((shared ?? countLocally(`user:${uid}:${bucket}`)) > max) reject(reply);
}
