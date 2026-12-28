import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startFakeUpstash } from './fake-upstash.js';

const redis = await startFakeUpstash();
after(() => redis.close());
process.env.UPSTASH_REDIS_REST_URL = redis.url;
process.env.UPSTASH_REDIS_REST_TOKEN = 'local-test';
const { cached, invalidate, CACHE } = await import('../src/utils/cache.js');

test('parallel misses run one loader per scope and serve subsequent hits from Redis', async () => {
  let calls = 0;
  const load = async () => ({ count: ++calls });
  const a = CACHE.crm('one'), b = CACHE.crm('two');
  assert.notEqual(CACHE.crm('all'), CACHE.crm('one'));
  const values = await Promise.all(Array.from({length: 20}, () => cached(a, 60, load)));
  assert.ok(values.every(v => v.count === 1));
  assert.equal((await cached(b, 60, load)).count, 2);
  assert.equal((await cached(a, 60, load)).count, 1);
  assert.equal(calls, 2);
  assert.equal(redis.calls.filter(c => c[0] === 'get' && c[1] === a).length, 2);
});

test('a write during a slow miss prevents the old result repopulating Redis', async () => {
  const key = CACHE.hrms;
  let start!: () => void, finish!: (n: number) => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const value = new Promise<number>(resolve => { finish = resolve; });
  const slow = cached(key, 60, () => { start(); return value; });
  await started;
  await invalidate(key);
  assert.equal(await cached(key, 60, async () => 2), 2);
  finish(1);
  assert.equal(await slow, 1);
  assert.equal(await cached(key, 60, async () => 3), 2);
});

test('failure does not poison subsequent reads', async () => {
  await assert.rejects(cached('retry', 60, async () => { throw Error('temporary'); }), /temporary/);
  assert.equal(await cached('retry', 60, async () => 7), 7);
});
