import { tryRedis } from '../config/redis.js';

// Only share a load inside one process and one exact data scope. Never cache a rejection.
interface Flight { result: Promise<unknown>; writing?: Promise<unknown> }
const pending = new Map<string, Flight>();

export function cached<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  const current = pending.get(key);
  if (current) return current.result as Promise<T>;
  const flight: Flight = { result: read() };
  pending.set(key, flight);
  return flight.result as Promise<T>;

  async function read(): Promise<T> {
    try {
      const hit = await tryRedis(r => r.get<T>(key));
      if (hit !== null && hit !== undefined) return hit;
      const value = await load();
      if (pending.get(key) === flight) {
        flight.writing = tryRedis(r => r.set(key, value, { ex: ttlSeconds }));
        await flight.writing;
      }
      return value;
    } finally {
      if (pending.get(key) === flight) pending.delete(key);
    }
  }
}

export async function invalidate(...keys: string[]): Promise<void> {
  if (!keys.length) return;
  // Detach slow reads before deleting. Order DEL after any SET we already issued.
  const writes = keys.map(key => {
    const current = pending.get(key);
    pending.delete(key);
    return current?.writing;
  });
  await Promise.all(writes);
  await tryRedis(r => r.del(...keys));
}

export const CACHE = {
  settings: 'company:settings',
  hrms: 'dashboard:hrms:summary',
  /** `all` is only ever read by users holding crm.all; everyone else gets a key with their own uid. */
  crm: (scope: string) => `dashboard:crm:summary:${scope}`,
};

export const invalidateHrms = () => invalidate(CACHE.hrms);
export const invalidateCrm = (...userIds: (string | null | undefined)[]) =>
  invalidate(CACHE.crm('all'), ...[...new Set(userIds)].filter((id): id is string => Boolean(id)).map(CACHE.crm));
