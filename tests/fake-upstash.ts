import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Minimal in-memory stand-in for the Upstash REST API, covering the commands this app uses. */
export async function startFakeUpstash() {
  const store = new Map<string, string>();
  const calls: string[][] = [];
  let failing = false;
  const run = (cmd: (string | number)[]): unknown => {
    const [name, key, value] = cmd.map(String) as [string, string, string];
    calls.push(cmd.map(String));
    switch (name.toLowerCase()) {
      case 'get': return store.get(key) ?? null;
      case 'set': store.set(key, value); return 'OK';
      case 'del': return cmd.slice(1).filter((k) => store.delete(String(k))).length;
      case 'incr': store.set(key, String(Number(store.get(key) ?? 0) + 1)); return Number(store.get(key));
      case 'expire': return 1;
      default: throw new Error(`Unsupported command ${name}`);
    }
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (failing) { res.statusCode = 500; res.end('{"error":"down"}'); return; }
      const encode = (v: unknown) => (typeof v === 'string' && v !== 'OK' && req.headers['upstash-encoding'] === 'base64' ? Buffer.from(v).toString('base64') : v);
      const body = JSON.parse(raw);
      const result = Array.isArray(body[0]) ? body.map((c: string[]) => ({ result: encode(run(c)) })) : { result: encode(run(body)) };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(result));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store, calls,
    fail: (on: boolean) => { failing = on; },
    close: () => new Promise((r) => server.close(r)),
  };
}
