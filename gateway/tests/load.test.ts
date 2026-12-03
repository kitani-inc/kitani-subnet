/**
 * Load and consistency test: many miners, many concurrent api2 requests, some miners dying mid-run, some
 * customers disconnecting mid-stream. Every request either completes with usage for api2 to bill or is a
 * 429 api2 serves elsewhere; every served stream is credited exactly once; nothing is left in flight.
 * Scale with LOAD_REQUESTS / LOAD_CONCURRENCY.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';
import { testDatabase, initializeTestDatabase } from './db';
import { ContextLimits } from '../src/context';
import { Hub } from '../src/hub';
import { Epochs } from '../src/scoring';
import { serve } from '../src/app';
import { RateLimiter } from '../src/limits';
import { connectMiner, makeFingerprint } from './fake-miner';

const MODEL = 'openai/gpt-oss-20b', INTERNAL = 'internal-load-key';
const REQUESTS = Number(process.env.LOAD_REQUESTS ?? 300), CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 60), MINERS = 8;
const sql = testDatabase();
const epochs = new Epochs(sql, '33'.repeat(32), 129, 360, 'OWNER');
const hub = new Hub({ attestor: null, fingerprints: new Map([[MODEL, makeFingerprint(MODEL, 'real', 8)]]), isRegistered: () => true,
  events: { check: (h, k, ok, m, d) => epochs.recordCheck(h, k, ok, m, d) }, attestationTtlMs: 3_600_000, requestTimeoutMs: 3000, openTier: true });
const deps = { context: new ContextLimits(sql), hub, epochs, internalKey: INTERNAL, limits: { handshakes: new RateLimiter(1000) } };
let server: ReturnType<typeof serve>;
const miners: any[] = [];

beforeAll(async () => {
  await initializeTestDatabase(sql);
  await sql`INSERT INTO models(id,context_length) VALUES(${MODEL},32768)`;
  server = serve(deps, 0);
  for (let i = 0; i < MINERS; i++) {
    const m = await connectMiner(`ws://127.0.0.1:${server.port}/v1/subnet/miner`, [MODEL], { seed: 'real', tier: i % 2 ? 'open' : 'private' });
    expect((await m.admitted).type).toBe('admit'); miners.push(m);
  }
});
afterAll(async () => { for (const m of miners) m.close(); server.stop(true); await sql.close(); });

test(`${REQUESTS} requests at concurrency ${CONCURRENCY}, with miner deaths and client aborts, reconcile exactly`, async () => {
  const statuses: Record<string, number> = {}, latencies: number[] = [];
  let next = 0, aborted = 0, usageSeen = 0;
  const one = async (i: number) => {
    const t = performance.now(), ac = new AbortController();
    const abortThis = i % 17 === 5;
    try {
      const r = await fetch(`http://127.0.0.1:${server.port}/internal/v1/chat/completions`, { method: 'POST', signal: ac.signal,
        headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json', 'x-kitani-tier': 'open', 'x-kitani-job-id': 'load_' + i },
        body: JSON.stringify({ model: MODEL, stream: i % 2 === 0, max_tokens: 24, messages: [{ role: 'user', content: 'load ' + i }] }) });
      if (abortThis && r.body) { const rd = r.body.getReader(); await rd.read(); ac.abort(); aborted++; statuses['aborted'] = (statuses['aborted'] ?? 0) + 1; return; }
      const text = await r.text();
      statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      if (r.status === 200) usageSeen += Number(text.includes('"usage"'));
      if (r.status === 200) latencies.push(performance.now() - t);
    } catch { statuses['client_error'] = (statuses['client_error'] ?? 0) + 1; }
  };
  const worker = async () => { while (next < REQUESTS) { const i = next++; if (i === Math.floor(REQUESTS / 3)) { miners[1].close(); miners[2].close(); } await one(i); } };
  const started = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const seconds = (performance.now() - started) / 1000;
  await Bun.sleep(500);
  latencies.sort((a, b) => a - b);
  const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))]?.toFixed(0);
  console.log(JSON.stringify({ requests: REQUESTS, concurrency: CONCURRENCY, seconds: +seconds.toFixed(2), rps: +(REQUESTS / seconds).toFixed(1),
    p50_ms: pct(0.5), p95_ms: pct(0.95), p99_ms: pct(0.99), statuses, miners_left: hub.hotkeys().length }));

  const ok = statuses['200'] ?? 0;
  // Miners full: 429, and api2 serves those on managed capacity. Every request is accounted for.
  expect(ok + aborted + (statuses['429'] ?? 0)).toBe(REQUESTS);
  expect(ok).toBeGreaterThan(REQUESTS * 0.3);
  // Only 200 or 429 (api2 then serves it elsewhere): never a 5xx.
  expect(Object.keys(statuses).filter(k => !['200', '429', 'aborted'].includes(k))).toEqual([]);
  expect(usageSeen).toBe(ok);                                   // api2 can bill every completed request
  // Every served stream credited exactly once, keyed by api2's job id; nothing left in flight.
  const [served] = await sql`SELECT COUNT(*)::int AS n, COUNT(DISTINCT job_id)::int AS d FROM subnet_served`;
  expect(served.n).toBe(served.d);
  expect(served.n).toBeGreaterThanOrEqual(ok); expect(served.n).toBeLessThanOrEqual(ok + aborted);
  expect(hub.stats().streams).toBe(0);
}, 120_000);
