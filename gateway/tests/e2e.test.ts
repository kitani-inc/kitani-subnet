import {ModerationOutage} from '../src/free-moderation';
import { LivenessSchedule } from '../src/liveness-schedule';
import {PaidRosters,planRoster} from '../src/paid-roster';
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { createPublicKey, verify } from 'node:crypto';
import { join } from 'node:path';
import { enableZdr, testDatabase, initializeTestDatabase } from './db';
import { ContextLimits } from '../src/context';
import { Attestor } from '../src/attestation';
import { GpuWorkPilot, type GpuRoundReport } from '../src/gpu-work-pilot';
import { compareCapacity } from '../src/capacity-canary';
import { candidatePairs, PairChecks } from '../src/pair-checks';
import { OpenDevicePilot } from '../src/open-device-pilot';
import { Hub, OPEN } from '../src/hub';
import { Epochs } from '../src/scoring';
import { serve, type AppDeps } from '../src/app';
import { DatabaseZdrPolicy, readOwnerSnapshot } from '../src/zdr';
import { SpotChecker } from '../src/spot';
import { toyGenerate } from './fake-miner';
import { RateLimiter } from '../src/limits';
import { Metrics } from '../src/metrics';
import { connectMiner, makeFingerprint } from './fake-miner';
import { setDatabaseBans } from '../src/miner-bans';
import { encodeAddress } from '@polkadot/util-crypto';

const MODEL = 'openai/gpt-oss-20b', INTERNAL = 'internal-test-key', TEE_GPU = 'GPU-0a1b2c3d-0000-1111-2222-33334444aaaa';
const sql = testDatabase();
let clock = Date.UTC(2026, 11, 2);
const epochs = new Epochs(sql, '22'.repeat(32), 129, 360, 'OWNER', () => clock);
// Stand-in for the Python attestation service: accepts only a quote whose report_data matches.
const attestor = new Attestor('http://attest', (async (_: string, init: any) => {
  const b = JSON.parse(init.body);
  if (b.tdx_quote === '5030') return new Response(null, {status:503});
  if (b.tdx_quote === 'ee01') return Response.json({ok:false,reason:'quote_invalid:failed to fetch collateral'});
  if (b.tdx_quote === 'ee02') return Response.json({ok:false,reason:'gpu_invalid:NRAS rejected the evidence'});
  const ok = b.tdx_quote.includes(b.expected_report_data);
  return Response.json(ok ? { ok: true, gpus: 1, gpu_uuids: [TEE_GPU] } : { ok: false, reason: 'report_data_mismatch' });
}) as any);
const FREE_MODEL = 'qwen/qwen4-35b-a3b';
const registered = new Set<string>();
const seeded = new Map<string, string>();
const FIRST_HOST = 'amazon/first-host-test';
const unseeded = makeFingerprint(FIRST_HOST, 'unused', 8);
unseeded.probes = unseeded.probes.map(p => ({ ...p, positions: [] }));
const hub = new Hub({ attestor, fingerprints: new Map([[MODEL, makeFingerprint(MODEL, 'qwen-real', 8)], [FIRST_HOST, unseeded], [FREE_MODEL, makeFingerprint(FREE_MODEL,'qwen-real',8)]]),
  isRegistered: h => registered.size === 0 || registered.has(h),
  events: { check: (h, k, ok, m, d) => epochs.recordCheck(h, k, ok, m, d) }, attestationTtlMs: 3_600_000, requestTimeoutMs: 1500, openTier: true,
  seedReference: async (m, h, k) => { const key = m + '|' + h; if (seeded.has(key)) return false; seeded.set(key, k); return true; } });
const context = new ContextLimits(sql);
const deps: AppDeps = { context, hub, epochs, internalKey: INTERNAL };
let server: ReturnType<typeof serve>, base = '', wsUrl = '';
const miners: { close(): void }[] = [];
const honest = { seed: 'qwen-real', attestation: (n: string, k: string) => ({ tdx_quote: 'aa' + require('../src/identity').reportData(n, k) }) };

beforeAll(async () => {
  server = serve(deps, 0);
  base = `http://127.0.0.1:${server.port}`; wsUrl = `ws://127.0.0.1:${server.port}/v1/subnet/miner`;
});
afterAll(async () => { server.stop(true); await sql.close(); });
beforeEach(async () => {
  for (const m of miners.splice(0)) m.close();
  await Bun.sleep(50);
  registered.clear();
  deps.minerUids = undefined;
  await initializeTestDatabase(sql);
  await sql`INSERT INTO models(id,context_length) VALUES(${MODEL},32768)`;
  deps.internalKey = INTERNAL; deps.defaultTier = undefined; context['context' as never] && (context as any).context.clear();
  deps.freeEligible = undefined; deps.zdrPolicy = undefined; deps.spot = undefined; deps.limits = undefined; deps.metrics = undefined; deps.metricsToken = undefined; deps.draining = false;
  (hub as any).o.allowSameIpPeers = false; (hub as any).o.onAttested = undefined;
});
const join_ = async (b: any, models = [MODEL]) => { const m = await connectMiner(wsUrl, models, b); miners.push(m); return { m, verdict: await m.admitted }; };
// api2 calling the gateway: internal key, its job id, the customer's request.
let jobSeq = 0;
const chat = (body: object, key = INTERNAL, tier?: string, job = 'job_' + ++jobSeq) => fetch(base + '/internal/v1/chat/completions', { method: 'POST',
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-kitani-job-id': job, ...(tier ? { 'x-kitani-tier': tier } : {}) }, body: JSON.stringify(body) });
/** api2 settling a job at its own price: what the miner is credited with at epoch close. */
const settle = (job: string, usd: number) => sql`INSERT INTO jobs(id,status,charged_cost_usd) VALUES(${job},'completed',${usd})`;
const msg = { model: MODEL, messages: [{ role: 'user', content: 'hello there' }], max_tokens: 6 };

test('a sampled inference comparison measures two v0.2.5 connector-only routes across addresses without credit or integrity checks', async () => {
  const registration = hub['o'].isRegistered;
  try {
    hub['o'].isRegistered = h => ({owner:'owner-' + h});
    const a = await join_({seed:'qwen-real',tier:'open', slots:2, version:'0.2.5'});
    const b = await join_({seed:'qwen-real',tier:'open', slots:2, version:'0.2.5'});
    hub['byHotkey'].get(a.m.hotkey)!.ip = '192.0.2.1';
    hub['byHotkey'].get(b.m.hotkey)!.ip = '192.0.2.2';
    expect(hub.ownerOf(a.m.hotkey)).not.toBe(hub.ownerOf(b.m.hotkey));
    expect(candidatePairs(hub.idleCapacitySlots())).toBeEmpty();
    const selection = new PairChecks().next(hub.idleCapacitySlots(),MODEL)!;
    expect(selection).toMatchObject({mode:'sampled_inference_pair', reason:'idle_route_rotation', eligibleRoutes:2});
    const before = await sql`SELECT COUNT(*)::int AS checks FROM subnet_checks`;
    const prompt = 'Return a synthetic test completion.', expected = toyGenerate('qwen-real', prompt, 6).map(p => p.token).join('');
    const result = await compareCapacity(selection.keys, 1, () => hub.idleCapacitySlots().filter(s => s.model === MODEL).length === 2, async hotkey => {
      const start = performance.now();
      let text = '';
      const body = { model:MODEL, messages:[{role:'user',content:prompt}], max_tokens:6, stream:true };
      for await (const chunk of hub.serveCapacityProbe(hotkey, body, AbortSignal.timeout(2_000))) {
        text += (chunk as {choices:{delta:{content?:string}}[]}).choices[0].delta.content ?? '';
      }
      return {completed:text === expected, tokens:6, first_content_ms:null, elapsed_ms:performance.now() - start};
    }, false);
    expect(result.status).toBe('measured');
    expect(result.runs.map(run => run.samples.length)).toEqual([1, 1, 2]);
    expect(await sql`SELECT COUNT(*)::int AS checks FROM subnet_checks`).toEqual(before);
    expect((await sql`SELECT (SELECT COUNT(*) FROM subnet_served)::int AS paid,
      (SELECT COUNT(*) FROM jobs)::int AS jobs, (SELECT COUNT(*) FROM subnet_verifications)::int AS verifications`)[0])
      .toEqual({paid:0, jobs:0, verifications:0});
    for (const hotkey of selection.keys) expect(hub.supportState(hotkey)?.models[0].customerStarts).toBe(0);
  } finally { hub['o'].isRegistered = registration; }
});

test('same owner across addresses nominates only eligible v0.2.5 miners and unrelated work invalidates the baseline', async () => {
  const registration = hub['o'].isRegistered;
  try {
    hub['o'].isRegistered = () => ({owner:'registered-owner'});
    const miner = {seed:'qwen-real',tier:'open',slots:2,version:'0.2.5'};
    const a = await join_(miner);
    const b = await join_(miner);
    await join_({...miner,version:'0.2.4'});
    await join_({...miner,slots:1});
    hub['byHotkey'].get(a.m.hotkey)!.ip = '192.0.2.1';
    hub['byHotkey'].get(b.m.hotkey)!.ip = '192.0.2.2';
    const candidates = candidatePairs(hub.idleCapacitySlots());
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({model:MODEL,match:'same_owner'});
    expect([...candidates[0].keys]).toEqual([a.m.hotkey,b.m.hotkey].sort());
    const observation = hub.capacityObservation(a.m.hotkey)!;
    expect(observation.uninterrupted()).toBe(true);
    for await (const _ of hub.serve(a.m.hotkey,msg)) { /* drain ordinary inference */ }
    expect(observation.uninterrupted()).toBe(false);
    expect(hub.supportState(a.m.hotkey)).not.toHaveProperty('reportedGpu');
  } finally { hub['o'].isRegistered = registration; }
});

test('honest attested miner is admitted after the token-spread test', async () => {
  const { verdict } = await join_(honest);
  expect(verdict).toMatchObject({ type: 'admit', models: [MODEL] });
  expect(verdict.results[MODEL].pass).toBe(true);
  expect((await (await fetch(base + '/internal/v1/models', { headers: { authorization: `Bearer ${INTERNAL}` } })).json()).data.map((m: any) => m.id)).toEqual([MODEL]);
});
test('an unavailable GPU benchmark on a signed WebSocket preserves admission, traffic and paid credit', async () => {
  let notify!: (result: GpuRoundReport) => void;
  const completed = new Promise<GpuRoundReport>(resolve => { notify = resolve; });
  hub['o'].gpuWorkPilot = new GpuWorkPilot(MODEL, notify);
  try {
    const {m,verdict} = await join_({...honest, tier:'open', version:'0.2.5', gpuWorkDevices:2});
    expect(verdict.type).toBe('admit');
    const old = await join_({...honest, tier:'open'});
    expect(old.verdict.type).toBe('admit');
    hub.sampleGpuWork();
    expect(await completed).toMatchObject({status:'inconclusive',eligible:1,tested:1,
      samples:[{hotkey:m.hotkey, declared_cuda_devices:2, status:'unavailable', share_of_tested_work:null}]});
    expect(old.m.events.some((frame: {type: string}) => frame.type === 'gpu_work_challenge')).toBe(false);
    const paid = await chat(msg, INTERNAL, 'open', 'gpu-shadow-test');
    expect(paid.status).toBe(200);
    await paid.text();
    expect((await sql`SELECT count(*)::int AS jobs FROM subnet_served`)[0].jobs).toBe(1);
    expect((await sql`SELECT count(*)::int AS failures FROM subnet_checks WHERE NOT ok`)[0].failures).toBe(0);
  } finally { delete hub['o'].gpuWorkPilot; }
});

test('a model shipped without a reference: the first host becomes it, later hosts must match', async () => {
  const first = await join_({ ...honest, seed: 'ergo-real', gpu: 'b300' }, [FIRST_HOST]);
  expect(first.verdict.type).toBe('admit');
  expect(seeded.get(FIRST_HOST + '|b300')).toBeDefined();
  expect(hub['o'].fingerprints.get(FIRST_HOST)!.probes[0].positions.length).toBe(8);
  expect((await join_({ ...honest, seed: 'other-weights', gpu: 'b300' }, [FIRST_HOST])).verdict.type).toBe('deny');
  expect((await join_({ ...honest, seed: 'ergo-real', gpu: 'b300' }, [FIRST_HOST])).verdict.type).toBe('admit');
  seeded.delete(FIRST_HOST + '|b300');
});

test('miner running different weights is refused', async () => {
  const { verdict } = await join_({ ...honest, seed: 'qwen-cheap' });
  expect(verdict).toMatchObject({ type: 'deny', reason: 'no_verified_models' });
  const [c] = await sql`SELECT ok,detail FROM subnet_checks WHERE kind='verify'`;
  expect(c).toMatchObject({ ok: false, detail: 'admission:spread_mismatch' });
});
test('unavailable attestation denies admission while preserving existing epoch work', async () => {
  for (const quote of ['5030', 'ee01', 'ee02']) {
    const {m, verdict} = await join_({ ...honest, attestation: () => ({ tdx_quote: quote }) });
    expect(verdict.type).toBe('deny');
    const [row] = await sql`SELECT count(*)::int AS failures FROM subnet_checks WHERE hotkey=${m.hotkey} AND NOT ok`;
    expect(row.failures).toBe(0);
  }
  const {m, verdict} = await join_({ ...honest, attestation: () => ({ tdx_quote: 'abcd' }) });
  expect(verdict.type).toBe('deny');
  const [row] = await sql`SELECT detail FROM subnet_checks WHERE hotkey=${m.hotkey} AND kind='attest' AND NOT ok`;
  expect(row.detail).toBe('report_data_mismatch');
});
test('bad or replayed attestation is refused', async () => {
  expect((await join_({ ...honest, attestation: () => ({ tdx_quote: 'ab'.repeat(40) }) })).verdict.reason).toStartWith('attestation_failed');
  let stolen = '';
  const first = await join_({ ...honest, attestation: (n: string, k: string) => { stolen = honest.attestation(n, k).tdx_quote; return { tdx_quote: stolen }; } });
  expect(first.verdict.type).toBe('admit');
  expect((await join_({ ...honest, attestation: () => ({ tdx_quote: stolen }) })).verdict.reason).toStartWith('attestation_failed');
});
test('unregistered hotkey is refused; unknown model is refused', async () => {
  registered.add('someone-else');
  expect((await join_(honest)).verdict.reason).toBe('not_registered');
  registered.clear();
  deps.minerUids = undefined;
  expect((await join_(honest, ['made/up-model'])).verdict.reason).toBe('no_verified_models');
});
test('streaming: usage is counted by the gateway, not the miner, and always sent for api2 to bill', async () => {
  await join_(honest);
  const r = await chat({ ...msg, stream: true }, INTERNAL, undefined, 'job_stream');
  expect(r.status).toBe(200); expect(r.headers.get('x-kitani-job')).toBe('job_stream');
  const text = await r.text();
  expect(text.trim().endsWith('data: [DONE]')).toBe(true);
  const last = JSON.parse(text.split('\n\n').filter(Boolean).at(-2)!.slice(6));
  expect(last.id).toBe('job_stream');
  expect(last.usage.completion_tokens).toBeGreaterThan(0);
  expect(last.usage.completion_tokens).toBeLessThanOrEqual(6);   // miner claimed 1,000,000
  expect(last.usage.total_tokens).toBe(last.usage.prompt_tokens + last.usage.completion_tokens);
  const [served] = await sql`SELECT job_id,hotkey FROM subnet_served`;
  expect(served.job_id).toBe('job_stream');
  expect(await sql`SELECT * FROM jobs`).toHaveLength(0);          // the gateway never bills
});
test('miner prefix-cache hits are passed on, capped at the prompt size', async () => {
  await join_({ ...honest, cached: 3 });
  const body = await (await chat(msg)).json();
  expect(body.usage.prompt_tokens_details.cached_tokens).toBe(3);
  await join_({ ...honest, cached: 10_000_000 });
  for (let i = 0; i < 20; i++) { const u = (await (await chat(msg)).json()).usage; expect(u.prompt_tokens_details.cached_tokens).toBeLessThanOrEqual(u.prompt_tokens); }
});
test('prompt tokens are never billed above what api2 reserved for the job', async () => {
  const send = (headers: Record<string, string>) => fetch(base + '/internal/v1/chat/completions', { method: 'POST',
    headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json', 'x-kitani-job-id': 'pt_' + Math.random().toString(36).slice(2), ...headers }, body: JSON.stringify(msg) });
  await join_({ ...honest, prompt: 500 });
  expect((await (await send({ 'x-kitani-input-reserved': '3' })).json()).usage.prompt_tokens).toBe(3);
  expect((await (await send({})).json()).usage.prompt_tokens).toBeGreaterThan(0);
});

test('non-streaming request returns an assembled completion with usage', async () => {
  await join_(honest);
  const body = await (await chat(msg)).json();
  expect(body.object).toBe('chat.completion');
  expect(body.choices[0].message.content.length).toBeGreaterThan(0);
  expect(body.usage.completion_tokens).toBeGreaterThan(0);
});
test('only api2 can call it; anything the subnet cannot take is 429 so api2 serves it elsewhere', async () => {
  expect((await chat(msg, 'wrong-key')).status).toBe(401);
  deps.internalKey = undefined;
  expect((await chat(msg, INTERNAL)).status).toBe(401);           // not configured: nothing accepted
  deps.internalKey = INTERNAL;
  expect((await chat(msg, INTERNAL, undefined, 'bad id!')).status).toBe(422);
  expect((await chat({ model: MODEL })).status).toBe(422);
  const none = await chat(msg);                                    // no miner serves it yet
  expect(none.status).toBe(429); expect((await none.json()).error.type).toBe('provider_capacity_full');
});
test('miner that dies before answering: 429 for api2 to fall back', async () => {
  const b: any = { ...honest };
  await join_(b); b.dieAfter = 0;
  expect((await chat(msg)).status).toBe(429);
  expect(hub.models()).toEqual([]);
  expect(await sql`SELECT * FROM subnet_served`).toHaveLength(0);
});
test('stalled miner: 429 after the timeout, nothing credited', async () => {
  // Admission probes also stall, so pass verification first, then flip to stalling.
  const b: any = { ...honest };
  await join_(b); b.stall = true;
  expect((await chat(msg)).status).toBe(429);
  expect(await sql`SELECT * FROM subnet_served`).toHaveLength(0);
});
test('a miner cannot inject frames into streams it does not own', async () => {
  await join_(honest);
  const b: any = { ...honest, forgeOtherStream: true };
  const r2 = await join_(b);
  expect(r2.verdict.type).toBe('admit');
  const body = await (await chat(msg)).json();
  expect(body.choices[0].message.content.length).toBeGreaterThan(0);
});
test('epoch closes once, is signed, and pays miners what api2 charged for their jobs', async () => {
  const { m } = await join_(honest);
  const { m: idle } = await join_(honest);
  await hub.liveness(m.hotkey); await hub.liveness(idle.hotkey);
  (hub as any).o.allowSameIpPeers = false;
  for (let i = 0; i < 4; i++) await (await chat(msg, INTERNAL, undefined, 'paid_' + i)).json();
  const served = await sql`SELECT job_id,hotkey FROM subnet_served ORDER BY job_id`;
  for (const s of served) await settle(s.job_id, 0.01);
  await sql`UPDATE jobs SET status='failed' WHERE id='paid_3'`;     // api2 failed it: no credit
  clock += 360 * 12 * 1000 + 11 * 60_000;
  const latest = await epochs.latest();
  const pub = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(latest.public_key, 'hex')]), format: 'der', type: 'spki' });
  expect(verify(null, Buffer.from(latest.payload), pub, Buffer.from(latest.signature, 'hex'))).toBe(true);
  const result = JSON.parse(latest.payload);
  const usd = (h: string) => result.stats[h]?.usd ?? 0;
  expect(usd(m.hotkey) + usd(idle.hotkey)).toBeCloseTo(0.03);
  expect(result.weights.reduce((a: number, w: any) => a + w.weight, 0)).toBeCloseTo(1);
  expect((await epochs.latest()).signature).toBe(latest.signature);   // stable
  const via = await (await fetch(base + '/v1/subnet/epochs/latest')).json();
  expect(via.signature).toBe(latest.signature);
});
test('an epoch is not closed until api2 has had time to settle its last jobs', async () => {
  const { m } = await join_(honest); await hub.liveness(m.hotkey);
  const ending = epochs.current();
  clock = (ending + 1) * 360 * 12 * 1000 + 60_000;                 // 1 minute after it ended
  const early = await fetch(base + '/v1/subnet/epochs/latest');
  if (early.status === 200) expect((await early.json()).epoch).toBeLessThan(ending);
  clock += 10 * 60_000;
  expect((await (await fetch(base + '/v1/subnet/epochs/latest')).json()).epoch).toBe(ending);
});
function livenessClock(hotkey: string) {
  let now = 0;
  const schedule = new LivenessSchedule(300_000, () => now, () => 0);
  const tick = async (ms: number) => {
    now = ms;
    let pending: ReturnType<Hub['liveness']> | undefined;
    await schedule.tick(() => [hotkey], async () => [], key => pending = hub.liveness(key));
    await pending;
  };
  const checks = () => sql`SELECT ok FROM subnet_checks WHERE kind='liveness' AND hotkey=${hotkey}`;
  return { tick, checks };
}

test('a gateway load-test hold defers the real probe, then records exactly one result', async () => {
  const { m } = await join_(honest);
  const { tick, checks } = livenessClock(m.hotkey);
  const hold = await hub.holdForCheck(m.hotkey, 0);
  try {
    expect(hold.idle).toBe(true);
    await tick(0);
    await tick(15_000);
    expect(await checks()).toHaveLength(0);
  } finally { hold.release(); }
  await tick(25_000);
  await tick(35_000);
  expect(await checks()).toEqual([{ok: true}]);
});

for (const reason of ['held','miner_busy']) test('a miner error claiming '+reason+' still fails the probe and cannot earn a retry', async () => {
  const b = { ...honest, connectorError: reason };
  const { m } = await join_(b);
  const { tick, checks } = livenessClock(m.hotkey);
  await tick(0);
  b.connectorError = '';
  await tick(15_000);
  expect(await checks()).toEqual([{ok: false}]);
});

test('idle model verification can finish before a deferred liveness probe', async () => {
  const b = { ...honest };
  const { m } = await join_(b);
  const { tick, checks } = livenessClock(m.hotkey);
  const verify = hub.verify.bind(hub);
  let idle = false;
  const spy = spyOn(hub, 'verify').mockImplementation(async (s, fp) => {
    if (s.models.get(MODEL)?.holding) {
      idle = true;
      await tick(0);
      b.seed = honest.seed;
    }
    return verify(s, fp);
  });
  b.seed = 'other-model';
  try { await hub.reverify(m.hotkey); } finally { spy.mockRestore(); }
  expect(idle).toBe(true);
  expect(hub.models()).toContain(MODEL);
  expect(await checks()).toHaveLength(0);
  await tick(10_000);
  expect(await checks()).toEqual([{ok: true}]);
});

test('reverification removes a miner that swaps weights after admission', async () => {
  const b: any = { ...honest };
  const { m } = await join_(b);
  b.seed = 'qwen-cheap';
  await hub.reverify(m.hotkey);
  expect(hub.models()).toEqual([]);
  await Bun.sleep(50);
  expect(m.events.some((e: any) => e.type === 'deny' && e.reason === 'verification_failed')).toBe(true);
  expect(await sql`SELECT id FROM subnet_checks WHERE kind='verify' AND NOT ok AND detail='spread_mismatch'`).toHaveLength(1);
});

test('an idle recheck timeout removes the route without recording failed integrity', async () => {
  const b = { ...honest, stall: false };
  const { m } = await join_(b);
  b.stall = true;
  const timeout = hub['o'].requestTimeoutMs;
  hub['o'].requestTimeoutMs = 30;
  try { await hub.reverify(m.hotkey); } finally { hub['o'].requestTimeoutMs = timeout; }
  expect(hub.models()).toEqual([]);
  expect(await sql`SELECT id FROM subnet_checks WHERE kind='verify' AND NOT ok`).toHaveLength(0);
});

test('a busy miner is deferred if the idle wait expires', async () => {
  const b = { ...honest, slots: 1, stall: false };
  const { m } = await join_(b);
  b.stall = true;
  const abort = new AbortController();
  const running = (async () => {
    try { for await (const _ of hub.serve(m.hotkey, msg, abort.signal)) {} } catch {}
  })();
  const wait = hub['o'].recheckIdleWaitMs;
  hub['o'].recheckIdleWaitMs = 0;
  try {
    await hub.reverify(m.hotkey);
    expect(hub.models()).toContain(MODEL);
    expect(await sql`SELECT id FROM subnet_checks WHERE kind='verify' AND NOT ok`).toHaveLength(0);
  } finally {
    abort.abort(); await running;
    hub['o'].recheckIdleWaitMs = wait;
  }
});

test('a re-check interrupted by the miner disconnecting records no failed verification', async () => {
  const { m } = await join_({ ...honest });
  const run = hub.reverify(m.hotkey);
  m.close();
  await run;
  expect(await sql`SELECT * FROM subnet_checks WHERE kind='verify' AND NOT ok`).toHaveLength(0);
});

test('a re-check that fails under load is retried idle and keeps an honest miner', async () => {
  const b: any = { ...honest };
  const { m } = await join_(b);
  b.seed = 'qwen-cheap';                                           // numerics off while "batched"...
  const log = console.log; let busy = false;
  console.log = (...a: unknown[]) => { if (String(a[0]).includes('recheck-busy')) { busy = true; b.seed = 'qwen-real'; } else log(...a); };
  try { await hub.reverify(m.hotkey); } finally { console.log = log; } // ...fine once idle
  expect(busy).toBe(true);
  expect(hub.models()).toEqual(['openai/gpt-oss-20b']);
  expect(m.events.some((e: any) => e.type === 'deny')).toBe(false);
});

const open = { seed: 'qwen-real', tier: 'open' as const };
test('open-tier miner joins without a TEE; it serves when the gateway default or api2 allows open', async () => {
  const { m, verdict } = await join_(open);
  expect(verdict.type).toBe('admit');
  expect(m.events.some((e: any) => e.type === 'attest')).toBe(false);
  expect((await chat(msg)).status).toBe(429);                      // default private: not for this miner
  const ok = await chat(msg, INTERNAL, 'open');
  expect(ok.status).toBe(200); expect(ok.headers.get('x-kitani-tier')).toBe('open');
  expect((await chat(msg, INTERNAL, 'gold')).status).toBe(422);
  const models = (await (await fetch(base + '/internal/v1/models', { headers: { authorization: `Bearer ${INTERNAL}` } })).json()).data;
  expect(models).toEqual([{ id: MODEL, object: 'model', owned_by: 'kitani-subnet', tiers: ['open'] }]);
  expect((await fetch(base + '/internal/v1/models')).status).toBe(401);
});
test('Qwen4 dispatches medium as low and none with the pinned default without route health errors', async () => {
  const model = 'qwen/qwen4-35b-a3b-uncensored';
  const fingerprints = hub['o'].fingerprints;
  fingerprints.set(model, makeFingerprint(model, open.seed, 8));
  try {
    const { m } = await join_(open, [model]);
    for (const effort of ['medium', 'none']) {
      const response = await chat({ ...msg, model, reasoning_effort: effort }, INTERNAL, 'open');
      expect(response.status).toBe(200);
      expect((await response.json()).choices[0].message.content).toBeTruthy();
    }
    const served = m.events.filter(frame => frame.type === 'serve' && frame.body.messages[0].content === msg.messages[0].content);
    expect(served).toHaveLength(2);
    expect(served[0].body.reasoning_effort).toBe('low');
    expect(served[1].body).not.toHaveProperty('reasoning_effort');
    expect(hub.supportState(m.hotkey)?.models[0].recent_dispatch).toMatchObject({attempts:2, errors:0});
  } finally {
    fingerprints.delete(model);
  }
});

test('open-tier-only launch: open miners serve by default; private still insists on TEE', async () => {
  await join_(open);
  deps.defaultTier = 'open';
  const ok = await chat(msg);
  expect(ok.status).toBe(200); expect(ok.headers.get('x-kitani-tier')).toBe('open');
  expect((await chat(msg, INTERNAL, 'private')).status).toBe(429);
});
test('private traffic never goes to an open miner, even when it has more capacity', async () => {
  await join_(open); await join_(honest);
  for (let i = 0; i < 3; i++) expect((await chat(msg)).headers.get('x-kitani-tier')).toBe('private');
});
test('a miner cannot claim a tier it did not sign', async () => {
  expect((await join_({ ...open, signedTier: 'private' })).verdict.reason).toBe('bad_signature');
});
test('logprobs are stripped unless the customer asked, and trimmed to what they asked for', async () => {
  await join_(honest);
  const plain = await (await chat({ ...msg, stream: true })).text();
  expect(plain).not.toContain('logprobs');
  const asked = await (await chat({ ...msg, stream: true, logprobs: true, top_logprobs: 2 })).text();
  const lp = JSON.parse(asked.split('\n\n')[0].slice(6)).choices[0].logprobs.content[0];
  expect(lp.top_logprobs).toHaveLength(2);
});
test('spot checks catch a miner that runs the real model only for known probes', async () => {
  // The cheater passes admission (fingerprint prompts get the real model) but serves a cheap model to customers.
  const { m: cheater } = await join_({ ...open, cheatOnTraffic: 'qwen-cheap' });
  expect(cheater.events.at(-1).type).toBe('admit');
  await join_(open); await join_(open);   // two honest open miners: verifier candidates
  const asChunks = (b: any) => toyGenerate('qwen-real', b.messages.at(-1).content, b.max_tokens)
    .map(p => ({ choices: [{ logprobs: { content: [{ token: p.token, top_logprobs: p.top }] } }] }));
  expect(hub.peers(MODEL, cheater.hotkey, 'open')).toEqual([]);          // same IP: never a verifier
  (hub as any).o.allowSameIpPeers = true;
  expect(hub.peers(MODEL, cheater.hotkey, 'open')).toHaveLength(2);
  expect(hub.peers(MODEL, cheater.hotkey, 'private')).toEqual([]);      // private requests: TEE verifiers only
  deps.spot = new SpotChecker({ hub, fingerprints: (hub as any).o.fingerprints, rate: 1, knownAnswerRate: 0,
    store: { eligible: async () => true, record: (h, k, ok, mo, d) => epochs.record(h, k, ok, mo, d), credit: (h, mo) => epochs.credit(h, mo) },
    reference: async b => asChunks(b) });
  // Exercise the cheating route deterministically; random routing can skip it entirely.
  const pick = spyOn(hub, 'pick').mockReturnValue(cheater.hotkey);
  try { await (await chat({ ...msg, messages: [{ role: 'user', content: 'customer 0' }] }, INTERNAL, 'open')).text(); }
  finally { pick.mockRestore(); }
  for (let i = 1; i < 6; i++) await (await chat({ ...msg, messages: [{ role: 'user', content: 'customer ' + i }] }, INTERNAL, 'open')).text();
  await Bun.sleep(300);
  const checks = await sql`SELECT hotkey,ok,detail FROM subnet_checks WHERE kind='spot'`;
  expect(checks.find((c: any) => c.hotkey === cheater.hotkey && c.ok === false)?.detail).toBe('reference_confirmed_mismatch');
  expect(checks.filter((c: any) => c.hotkey !== cheater.hotkey).every((c: any) => c.ok)).toBe(true);
  expect(Number((await sql`SELECT COUNT(*)::int AS n FROM subnet_verifications`)[0].n)).toBeGreaterThan(0);
  clock += 360 * 12 * 1000 + 11 * 60_000;
  const weights = JSON.parse((await epochs.latest()).payload).weights.map((w: any) => w.hotkey);
  expect(weights).not.toContain(cheater.hotkey);
});
test('spot replays skip busy miners and yield the last available slot to paid traffic', async () => {
  const {m: origin} = await join_(open);
  const behavior = {...honest, slots: 1, stall: false};
  const {m: peer} = await join_(behavior);
  hub['o'].allowSameIpPeers = true;
  behavior.stall = true;
  const prompt = 'spot replay fixture';
  const replayBody = {...msg, messages: [{role: 'user', content: prompt}]};
  const abort = new AbortController();
  const active = hub.serve(peer.hotkey, msg, abort.signal).next().catch(() => undefined);
  try {
    expect(hub.peers(MODEL, origin.hotkey, 'open', true)).not.toContain(peer.hotkey);
    expect(await hub.collectIdlePeer(peer.hotkey, origin.hotkey, 'open', replayBody, 5)).toEqual([]);
  } finally {
    abort.abort();
    await active;
  }
  const replays = () => peer.events.filter(f => f.type === 'serve' && f.body.messages[0].content === prompt);
  const replay = hub.collectIdlePeer(peer.hotkey, origin.hotkey, 'open', replayBody, 5).catch(() => []);
  for (let i = 0; i < 60 && !replays().length; i++) await Bun.sleep(5);
  expect(replays()).toHaveLength(1);
  behavior.stall = false;
  expect((await chat(msg, INTERNAL, 'private')).status).toBe(200);
  expect(await replay).toEqual([]);
});
test('a miner that leaves out logprobs on customer traffic is gated and loses the model', async () => {
  const { m: dodger } = await join_({ ...open, omitLogprobsOnTraffic: true });
  expect(dodger.events.at(-1).type).toBe('admit');                       // probes get logprobs
  const r = await chat({ ...msg, max_tokens: 16 }, INTERNAL, 'open');
  expect(r.status).toBe(200); await r.json();                            // the customer is still served
  await Bun.sleep(100);
  const [c] = await sql`SELECT ok,detail FROM subnet_checks WHERE hotkey=${dodger.hotkey} AND kind='spot'`;
  expect(c).toMatchObject({ ok: false, detail: 'missing_logprobs' });
  expect(dodger.events.at(-1)).toMatchObject({ type: 'deny', reason: 'missing_logprobs' });
  expect((await chat(msg, INTERNAL, 'open')).status).toBe(429);          // no traffic for it any more
});
test('padded logprobs do not inflate the bill', async () => {
  await join_(honest);
  const honestUsage = (await (await chat({ ...msg, max_tokens: 16 })).json()).usage.completion_tokens;
  for (const m of miners.splice(0)) m.close(); await Bun.sleep(50);
  await join_({ ...honest, padLogprobs: 10 });
  const padded = (await (await chat({ ...msg, max_tokens: 16 })).json()).usage.completion_tokens;
  expect(padded).toBeLessThanOrEqual(Math.ceil(honestUsage * 1.5) + 16 + 1);
  expect(padded).toBeLessThan(honestUsage * 10);
});
test('a miner flooding a stream is cut off at the stream limit', async () => {
  await join_({ ...honest, flood: 500 });
  const r = await chat({ ...msg, max_tokens: 6, stream: true });          // at most 6*2+64 chunks allowed
  const text = await r.text();
  expect((text.match(/"content":"x"/g) ?? []).length).toBeLessThanOrEqual(76);
  expect(text).toContain('data: [DONE]');
});
test('verifier eligibility: 7 days of history and no failures in 30 days; failed admission attempts do not count', async () => {
  const at = (days: number) => new Date(clock - days * 86_400_000);
  await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,created_at) VALUES
    ('OLD',1,'liveness',true,${at(10)}), ('NEW',1,'liveness',true,${at(2)}),
    ('FLAGGED',1,'liveness',true,${at(40)}), ('FLAGGED',1,'spot',false,${at(5)}),
    ('REFORMED',1,'liveness',true,${at(60)}), ('REFORMED',1,'verifier',false,${at(45)}),
    ('FLAKY',1,'liveness',true,${at(20)}), ('FLAKY',1,'liveness',false,${at(1)}),
    ('RETRIED',1,'liveness',true,${at(20)})`;
  await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail,created_at) VALUES ('RETRIED',1,'verify',false,'admission:spread_mismatch',${at(1)})`;
  const got = Object.fromEntries(await Promise.all(['OLD', 'NEW', 'FLAGGED', 'REFORMED', 'FLAKY', 'NEVER', 'RETRIED'].map(async h => [h, await epochs.eligible(h)])));
  expect(got).toEqual({ OLD: true, NEW: false, FLAGGED: false, REFORMED: true, FLAKY: true, NEVER: false, RETRIED: true });
});

test('context window: an oversized request gets a 400; the default output is clamped', async () => {
  await join_(honest);
  await sql`UPDATE models SET context_length=100 WHERE id=${MODEL}`; (context as any).context.clear();
  expect((await chat({ ...msg, max_tokens: 500 })).status).toBe(400);
  const { max_tokens, ...noMax } = msg;
  const body = await (await chat(noMax)).json();
  expect(body.usage.prompt_tokens + body.usage.completion_tokens).toBeLessThanOrEqual(100);
  await sql`UPDATE models SET context_length=32768 WHERE id=${MODEL}`; (context as any).context.clear();
});
test('metrics require the bearer token', async () => {
  await join_(honest);
  deps.metrics = new Metrics(); deps.metricsToken = 'mt';
  deps.metrics.gauge('kitani_subnet_miners', () => hub.stats().private, { tier: 'private' });
  await (await chat(msg)).json();
  expect((await fetch(base + '/metrics')).status).toBe(404);
  const text = await (await fetch(base + '/metrics', { headers: { authorization: 'Bearer mt' } })).text();
  expect(text).toContain('kitani_subnet_requests_total{status="200"} 1');
  expect(text).not.toContain(INTERNAL);
  expect(text).toContain('kitani_subnet_miners{tier="private"} 1');
  expect(text).toContain('kitani_subnet_ttft_seconds_count{tier="private"} 1');
});
test('draining refuses new requests and new miners', async () => {
  await join_(honest);
  deps.draining = true;
  expect((await chat(msg)).status).toBe(429);
  expect((await fetch(base + '/health')).status).toBe(503);
  expect((await fetch(base + '/v1/subnet/miner')).status).toBe(503);
});
test('miner handshake flood from one IP is limited', async () => {
  deps.limits = { handshakes: new RateLimiter(60, 3) };
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await fetch(base + '/v1/subnet/miner')).status);
  expect(codes).toEqual([426, 426, 426, 429, 429]);
});

test('if the picked miner fails before its first token, another miner serves', async () => {
  const dying: any = { ...honest }; await join_(dying); await join_(honest);
  dying.dieAfter = 0;
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await chat(msg)).status);
  expect(statuses).toEqual([200, 200, 200, 200]);
  expect(await sql`SELECT * FROM subnet_served`).toHaveLength(4);
});

const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
test('tool calls stream through and are assembled for non-streaming clients', async () => {
  await join_(honest);
  const body = await (await chat({ ...msg, tools })).json();
  expect(body.choices[0].finish_reason).toBe('tool_calls');
  expect(body.choices[0].message.tool_calls).toEqual([{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris","unit":"c"}' } }]);
  expect(body.usage.completion_tokens).toBeGreaterThan(0);              // tool-call arguments count as output
  const streamed = await (await chat({ ...msg, tools, stream: true })).text();
  expect(streamed).toContain('"tool_calls"'); expect(streamed).toContain('data: [DONE]');
  const followUp = { ...msg, tools, messages: [...msg.messages, body.choices[0].message,
    { role: 'tool', tool_call_id: 'call_1', content: '18C' }] };
  expect((await chat(followUp)).status).toBe(200);
  expect((await chat({ ...msg, tools: [{ type: 'nope' }] })).status).toBe(422);
});
test('no customer API here: public chat, responses and models are not served', async () => {
  for (const [path, method] of [['/v1/chat/completions', 'POST'], ['/v1/responses', 'POST'], ['/v1/models', 'GET'], ['/v1/embeddings', 'POST']])
    expect((await fetch(base + path, { method, headers: { authorization: 'Bearer sk-test' }, body: method === 'POST' ? '{}' : undefined })).status).toBe(404);
  expect((await chat({ ...msg, model: 'z-ai/glm-5.3' })).status).toBe(429);
});

test('reasoning in vLLM 0.27\'s `reasoning` field is delivered and billed; usage is the exact token count', async () => {
  const { TokenCounter } = await import('../src/app');
  const t = new TokenCounter();
  t.add({ choices: [{ delta: { reasoning: 'The user' }, logprobs: { content: [{ token: 'The' }, { token: ' user' }] } }] });
  t.add({ choices: [{ delta: { content: 'Hi' }, logprobs: { content: [{ token: 'Hi' }] } }] });
  expect(t.count()).toBe(3); expect(t.source()).toBe('logprobs');
  const noLp = new TokenCounter();
  noLp.add({ choices: [{ delta: { reasoning: 'a long chain of thought here' } }] });
  expect(noLp.count()).toBeGreaterThan(0); expect(noLp.source()).toBe('text');
  const liar = new TokenCounter();                                   // 1000 fake positions for one word
  liar.add({ choices: [{ delta: { content: 'x' }, logprobs: { content: Array.from({ length: 1000 }, () => ({ token: 'x' })) } }] });
  expect(liar.count()).toBeLessThan(30); expect(liar.source()).toBe('capped');
});
test('with the model tokenizer, billing allows only a few tokens of parser markup over the delivered text', async () => {
  const { TokenCounter } = await import('../src/app');
  const words = { count: (s: string) => s.split(/\s+/).filter(Boolean).length };   // stand-in tokenizer: one token per word
  const text = Array.from({ length: 200 }, (_, i) => 'w' + i).join(' ');
  const honest = new TokenCounter(words);
  honest.add({ choices: [{ delta: { content: text }, logprobs: { content: Array.from({ length: 203 }, () => ({ token: 'w' })) } }] });
  expect(honest.count()).toBe(203);                                    // 200 words + 3 markup tokens: billed exactly
  const padded = new TokenCounter(words);                              // split every token in three
  padded.add({ choices: [{ delta: { content: text }, logprobs: { content: Array.from({ length: 600 }, () => ({ token: 'w' })) } }] });
  expect(padded.count()).toBe(Math.ceil(200 * 1.02) + 8);              // capped at the tokenizer count + allowance
  const dodger = new TokenCounter(words);
  dodger.add({ choices: [{ delta: { content: text } }] });
  expect(dodger.missingLogprobs()).toBe(true); expect(dodger.count()).toBe(200);
  expect(honest.missingLogprobs()).toBe(false);
});
test('leaderboard: online miners, this epoch\'s traffic and the last epoch, nothing private', async () => {
  const { m } = await join_(honest);
  deps.minerUids = async () => ({ [m.hotkey]: 0 });
  await (await chat(msg)).json();
  await Bun.sleep(100);
  const r = await fetch(base + '/v1/subnet/leaderboard');
  expect(r.status).toBe(200);
  const b = await r.json();
  const me = b.miners.find((x: any) => x.hotkey === m.hotkey);
  expect(me).toMatchObject({ uid: 0, online: true, models: [MODEL], epoch_requests: 1 });
  expect(b.epoch.ends).toBeGreaterThan(b.epoch.started);
  expect(JSON.stringify(b)).not.toContain('127.0.0.1');            // no IPs
  expect(JSON.stringify(b)).not.toContain('usd');                  // no revenue
});

const zdrChat=(key=INTERNAL)=>fetch(base+'/internal/v1/zdr/chat/completions',{method:'POST',headers:{authorization:`Bearer ${key}`,'content-type':'application/json','x-kitani-job-id':'zdr_'+ ++jobSeq},body:JSON.stringify(msg)});
const owner = '5' + 'A'.repeat(47), nextOwner = '5' + 'B'.repeat(47);
async function joinZdr(profile: typeof honest | typeof open, coldkey = owner) {
  const original = hub['o'].isRegistered;
  hub['o'].isRegistered = () => ({ owner: coldkey });
  try { return await join_(profile); } finally { hub['o'].isRegistered = original; }
}


test('ZDR overflow can use a consented Open seat once, never an unapproved primary or a linked wallet', async () => {
  const model = FREE_MODEL;
  await sql`INSERT INTO models(id,context_length) VALUES(${model},32768)`;
  const original = hub['o'].isRegistered, roster = hub['o'].paidRoster;
  const detail = epochs.servedDetail;
  try {
    epochs.servedDetail = true; // Same v2 accounting mode as server.ts with schema 108.
    hub['o'].isRegistered = () => ({owner});
    const {m:primary} = await join_(open,[model]);
    hub['o'].isRegistered = () => ({owner:nextOwner});
    const {m:overflow} = await join_(open,[model]);
    hub['o'].paidRoster = () => ({members:[
      {model,owner,hotkey:primary.hotkey,role:'primary',tier:'zdr',slots:4},
      {model,owner:nextOwner,hotkey:overflow.hotkey,role:'reserve',tier:'open',slots:4},
    ]});
    const owners = {[primary.hotkey]:owner,[overflow.hotkey]:nextOwner};
    deps.zdrPolicy = new DatabaseZdrPolicy(sql,async()=>({owners, block:100, synced_at:Date.now()/1000}));
    let replays = 0;
    deps.spot = {maybe:()=>{replays++;}} as any;
    const send = (avoid?:string) => fetch(base+'/internal/v1/zdr/chat/completions',{
      method:'POST',body:JSON.stringify({...msg,model}),headers:{
        authorization:'Bearer '+INTERNAL,'content-type':'application/json','x-kitani-job-id':'zdr_'+ ++jobSeq,
        ...(avoid ? {'x-kitani-avoid-wallets':avoid} : {}),
      },
    });
    expect((await send()).status).toBe(429);
    await enableZdr(sql,overflow.hotkey,nextOwner);
    expect((await send(nextOwner)).status).toBe(429);
    const r = await send();
    expect(r.status).toBe(200);
    expect(r.headers.get('x-kitani-zdr')).toBe('true');
    await r.json();
    // A duplicate completion cannot earn a second credit or change the original attribution.
    await epochs.recordServed(r.headers.get('x-kitani-job')!,primary.hotkey,model,{zdr:false});
    await sql`UPDATE subnet_zdr_providers SET enabled=false WHERE hotkey=${overflow.hotkey}`;
    expect((await send()).status).toBe(429);
    expect(replays).toBe(0);
    const served = await sql`SELECT hotkey,zdr,model FROM subnet_served`;
    expect([...served]).toEqual([{hotkey:overflow.hotkey,zdr:true,model}]);
  } finally {
    epochs.servedDetail = detail;
    hub['o'].isRegistered = original;
    hub['o'].paidRoster = roster;
  }
});

test('ZDR checks ownership, coldkey verification, blocks and per-hotkey consent on each dispatch', async () => {
  const { m } = await joinZdr(open);
  const { m: sibling } = await joinZdr(open);
  const owners = { [m.hotkey]: owner, [sibling.hotkey]: owner };
  const policy = new DatabaseZdrPolicy(sql, async () => ({ owners, block: 100, synced_at: Date.now() / 1000 }));
  deps.zdrPolicy = policy;
  expect((await zdrChat('wrong')).status).toBe(401);
  expect((await zdrChat()).status).toBe(429);
  await enableZdr(sql, m.hotkey, owner);
  expect([...await policy.approvedHotkeys()]).toEqual([m.hotkey]);

  let replays = 0;
  deps.spot = { maybe: () => { replays++; } } as any;
  const r = await zdrChat();
  expect(r.status).toBe(200);
  expect(r.headers.get('x-kitani-tier')).toBe('open');
  expect(r.headers.get('x-kitani-zdr')).toBe('true');
  await r.json();
  await Bun.sleep(50);
  expect(replays).toBe(0);
  expect((await sql`SELECT hotkey FROM subnet_served`).map((row: any) => row.hotkey)).toEqual([m.hotkey]);

  await sql`UPDATE subnet_zdr_coldkeys SET status = 'revoked' WHERE coldkey = ${owner}`;
  expect((await zdrChat()).status).toBe(429);
  await sql`UPDATE subnet_zdr_coldkeys SET status = 'verified' WHERE coldkey = ${owner}`;
  await sql`UPDATE subnet_zdr_providers SET operator_blocked = true WHERE hotkey = ${m.hotkey}`;
  expect((await zdrChat()).status).toBe(429);
  await sql`UPDATE subnet_zdr_providers SET operator_blocked = false, enabled = false WHERE hotkey = ${m.hotkey}`;
  expect((await zdrChat()).status).toBe(429);
  expect((await chat(msg, INTERNAL, 'open')).status).toBe(200);
});

test('ownership reconciliation preserves valid enabled siblings when another hotkey moves', async () => {
  const { m: first } = await joinZdr(open);
  const { m: sibling } = await joinZdr(open);
  const { m: moved } = await joinZdr(open);
  for (const miner of [first, sibling, moved]) await enableZdr(sql, miner.hotkey, owner);
  const owners = { [first.hotkey]: owner, [sibling.hotkey]: owner, [moved.hotkey]: nextOwner };
  const policy = new DatabaseZdrPolicy(sql, async () => ({ owners, block: 100, synced_at: Date.now() / 1000 + 1 }));
  expect(await policy.disableObsoleteBindings()).toBe(1);
  expect(await policy.disableObsoleteBindings()).toBe(0);
  expect(await policy.approvedHotkeys()).toEqual(new Set([first.hotkey, sibling.hotkey]));
});

test('a transferred key loses the old grant and its old socket cannot use a new grant', async () => {
  const { m } = await joinZdr(open);
  const owners = { [m.hotkey]: owner };
  let observedAt = Date.now() / 1000 - 60;
  const policy = new DatabaseZdrPolicy(sql, async () => ({ owners, synced_at: observedAt, block: 100 }));
  deps.zdrPolicy = policy;
  await enableZdr(sql, m.hotkey, owner);
  owners[m.hotkey] = nextOwner;
  expect((await zdrChat()).status).toBe(429);
  expect(await policy.disableObsoleteBindings()).toBe(0); // The grant is newer than this snapshot.
  observedAt = Date.now() / 1000 + 1;
  expect(await policy.disableObsoleteBindings()).toBe(1);
  expect(await policy.disableObsoleteBindings()).toBe(0);
  owners[m.hotkey] = owner;
  expect((await zdrChat()).status).toBe(429);

  owners[m.hotkey] = nextOwner;
  await enableZdr(sql, m.hotkey, nextOwner);
  expect((await policy.approvedHotkeys()).has(m.hotkey)).toBe(true);
  expect((await zdrChat()).status).toBe(429); // Socket still belongs to its old registration.
});

test('support reports effective consent read-only; dispatch persists a newly observed transfer', async () => {
  const { m } = await joinZdr(open);
  await enableZdr(sql, m.hotkey, owner);
  const owners = { [m.hotkey]: nextOwner };
  const policy = new DatabaseZdrPolicy(sql, async () => ({ owners, block: 101, synced_at: Date.now() / 1000 + 0.5 }));
  deps.zdrPolicy = policy;
  const supportToken = 'synthetic-support-token-32-characters';
  const api = serve({ ...deps, supportToken }, 0);
  try {
    const url = new URL('/support/miner', api.url);
    url.searchParams.set('hotkey', m.hotkey);
    const response = await fetch(url, { headers: { authorization: 'Bearer ' + supportToken } });
    expect(response.status).toBe(200);
    expect((await response.json()).flag).toBe(false);
    expect((await sql`SELECT enabled FROM subnet_zdr_providers WHERE hotkey = ${m.hotkey}`)[0].enabled).toBe(true);
    expect((await zdrChat()).status).toBe(429);
    expect((await sql`SELECT enabled FROM subnet_zdr_providers WHERE hotkey = ${m.hotkey}`)[0].enabled).toBe(false);
    owners[m.hotkey] = owner;
    expect((await zdrChat()).status).toBe(429);
  } finally { api.stop(true); }
});

test('ZDR fails closed when the policy is missing or unavailable',async()=>{
 await join_(open);expect((await zdrChat()).status).toBe(429);
 deps.zdrPolicy={approvedHotkeys:async()=>undefined as any};
 expect((await zdrChat()).status).toBe(429);
 deps.zdrPolicy={approvedHotkeys:async()=>{throw new Error('database unavailable')}};
 expect((await zdrChat()).status).toBe(429);
});

test('a genuinely attested miner also needs current ZDR consent', async () => {
  const { m } = await joinZdr(honest);
  deps.zdrPolicy = new DatabaseZdrPolicy(sql, async () => ({ owners: { [m.hotkey]: owner }, block: 100, synced_at: Date.now() / 1000 }));
  expect(hub.teeVerified(m.hotkey)).toBe(true);
  expect((await zdrChat()).status).toBe(429);
  await enableZdr(sql, m.hotkey, owner);
  const r = await zdrChat();
  expect(r.status).toBe(200);
  expect(r.headers.get('x-kitani-tier')).toBe('private');
  await r.json();
  await sql`UPDATE subnet_zdr_providers SET enabled = false WHERE hotkey = ${m.hotkey}`;
  expect((await zdrChat()).status).toBe(429);
});

test('ZDR refuses missing, stale, wrong-subnet or malformed registry snapshots', async () => {
  const snapshot = { owners: { [owner]: nextOwner }, uids: { [owner]: 0 }, block: 100, netuid: 132, synced_at: Date.now() / 1000 };
  let result: Response;
  const registry = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => result });
  try {
    for (const body of [null, { ...snapshot, block: null }, { ...snapshot, netuid: 99 }, { ...snapshot, synced_at: snapshot.synced_at - 601 },
      { ...snapshot, owners: { [owner]: null } }, { ...snapshot, owners: {}, uids: {} },
      { ...snapshot, uids: {} }, { ...snapshot, owners: {} }, { ...snapshot, uids: { [nextOwner]: 0 } },
      { ...snapshot, owners: { [owner]: owner, [nextOwner]: owner }, uids: { [owner]: 0, [nextOwner]: 0 } }]) {
      result = Response.json(body);
      await expect(readOwnerSnapshot(String(registry.url).replace(/\/$/, ''), 132)).rejects.toThrow();
    }
    result = new Response(null, { status: 503 });
    await expect(readOwnerSnapshot(String(registry.url).replace(/\/$/, ''), 132)).rejects.toThrow();
    result = Response.json(snapshot);
    expect((await readOwnerSnapshot(String(registry.url).replace(/\/$/, ''), 132)).owners[owner]).toBe(nextOwner);
  } finally { registry.stop(true); }
});
test('ZDR retries recheck approval and cannot fall through to an unapproved miner',async()=>{
 const dying:any={...open};const {m}=await join_(dying);await join_(open);dying.dieAfter=0;
 let reads=0;deps.zdrPolicy={approvedHotkeys:async()=>{reads++;return new Set(reads===1?[m.hotkey]:[])}};
 expect((await zdrChat()).status).toBe(429);expect(reads).toBeGreaterThan(1);
 expect(await sql`SELECT * FROM subnet_served`).toHaveLength(0);
});

test('the first close-enough miner of a GPU class seeds its reference; a wrong model cannot', async () => {
  const cheat = await join_({ seed: 'qwen-cheap', tier: 'open', gpu: 'fakegpu' });
  expect(cheat.verdict.type).toBe('deny');
  expect(seeded.size).toBe(0);
  const noGpu = await join_({ seed: 'qwen-real', noise: 1.5, tier: 'open' });
  expect(noGpu.verdict.type).toBe('deny');                         // near miss, but no GPU class reported
  const first = await join_({ seed: 'qwen-real', noise: 1.5, tier: 'open', gpu: 'rtx5090' });
  expect(first.verdict).toMatchObject({ type: 'admit', models: [MODEL] });
  expect(seeded.get(MODEL + '|rtx5090')).toBeTruthy();
  expect(first.verdict.results[MODEL].reference).toBe('rtx5090');
  const again = await join_({ seed: 'qwen-cheap', tier: 'open', gpu: 'rtx5090' });
  expect(again.verdict.type).toBe('deny');                         // the class has a reference now
  expect(seeded.size).toBe(1);
  const maxq = await join_({ seed: 'qwen-cheap', tier: 'open', gpu: 'rtxpro6000blackwellmaxqworkstationeditio' });
  expect(maxq.verdict.type).toBe('deny');
  expect([...seeded.keys()].some(k => k.includes('blackwell'))).toBe(false);   // stored under the chip name only
});

test('every miner gets at least the minimum share, even next to a much larger one', async () => {
  const big = await join_({ seed: 'qwen-real', tier: 'open', slots: 200 }), small = await join_({ seed: 'qwen-real', tier: 'open', slots: 1 });
  const rnd = (hub as any).o.random; let i = 0; (hub as any).o.random = () => (i++ % 1000) / 1000;
  const counts = new Map<string, number>();
  for (let k = 0; k < 1000; k++) { const h = hub.pick(MODEL, OPEN)!; counts.set(h, (counts.get(h) ?? 0) + 1); }
  (hub as any).o.random = rnd;
  expect(counts.get(small.m.hotkey) ?? 0).toBeGreaterThanOrEqual(30);
  expect(counts.get(big.m.hotkey) ?? 0).toBeGreaterThan(900);
});

test('a conversation sticks to one miner while it has room, so its prefix cache is reused', async () => {
  const a = await join_({ seed: 'qwen-real', tier: 'open' }), b = await join_({ seed: 'qwen-real', tier: 'open' });
  const first = hub.pick(MODEL, OPEN, undefined, undefined, 'conv-1')!;
  for (let i = 0; i < 50; i++) expect(hub.pick(MODEL, OPEN, undefined, undefined, 'conv-1')).toBe(first);
  const other = first === a.m.hotkey ? b.m.hotkey : a.m.hotkey;
  expect(hub.pick(MODEL, OPEN, new Set([first]), undefined, 'conv-1')).toBe(other);   // unavailable: moves...
  expect(hub.pick(MODEL, OPEN, undefined, undefined, 'conv-1')).toBe(other);          // ...and sticks to the new one
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) seen.add(hub.pick(MODEL, OPEN, undefined, undefined, 'c' + i)!);
  expect(seen.size).toBe(2);                                                           // new conversations still spread
});

test('ttft routing prefers the miner with the lowest measured time to first token, still measuring the rest', async () => {
  const a = await join_({ seed: 'qwen-real', tier: 'open' }), b = await join_({ seed: 'qwen-real', tier: 'open' });
  hub.recordTtft(a.m.hotkey, MODEL, 900, 500); hub.recordTtft(b.m.hotkey, MODEL, 200, 500);
  const counts = new Map<string, number>();
  for (let i = 0; i < 400; i++) { const h = hub.pick(MODEL, OPEN, undefined, undefined, undefined, true)!; counts.set(h, (counts.get(h) ?? 0) + 1); }
  expect(counts.get(b.m.hotkey)!).toBeGreaterThan(340);
  expect(counts.get(a.m.hotkey) ?? 0).toBeGreaterThan(0);                                // exploration keeps measuring
  hub.recordTtft(a.m.hotkey, MODEL, 2000, 13000);                                          // long prompt: scaled down to compare fairly
  expect(hub.ttftOf(a.m.hotkey, MODEL)!).toBeLessThan(900);
  const r = await fetch(base + '/internal/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json', 'x-kitani-job-id': 'ttft_job', 'x-kitani-tier': 'open', 'x-kitani-routing': 'ttft' }, body: JSON.stringify(msg) });
  expect(r.status).toBe(200);
});

test('requests are spread over miners in proportion to free capacity', async () => {
  const a = await join_({ seed: 'qwen-real', tier: 'open' }), b = await join_({ seed: 'qwen-real', tier: 'open' });
  const counts = new Map<string, number>();
  for (let i = 0; i < 400; i++) { const h = hub.pick(MODEL, OPEN)!; counts.set(h, (counts.get(h) ?? 0) + 1); }
  for (const m of [a.m, b.m]) expect(counts.get(m.hotkey) ?? 0).toBeGreaterThan(20);
});

test('a drained miner remains connected but cannot receive new customer or verifier work', async () => {
  const {m} = await join_(honest);
  const drained = new Promise<void>(resolve => m.ws.addEventListener('message', event => {
    const f = JSON.parse(String(event.data));
    if (f.type === 'draining' && f.active === 0) resolve();
  }));
  m.ws.send(JSON.stringify({type: 'drain'}));
  await drained;
  expect(hub.supportState(m.hotkey)?.draining).toBe(true);
  expect(hub.pick(MODEL)).toBeNull();
  expect(hub.models()).not.toContain(MODEL);
});

test('repeated dispatch timeouts prefer another eligible route and preserve the approved fallback', async () => {
  const behavior = {...honest, stall:false};
  const a = await join_(behavior);
  for (let i=0; i<2; i++) expect((await chat(msg)).status).toBe(200);
  behavior.stall = true;
  for (let i=0; i<3; i++) expect((await chat(msg)).status).toBe(429);
  expect(hub.supportState(a.m.hotkey)?.models[0].recent_dispatch).toMatchObject({attempts:5,timeouts:3,deprioritized:true});
  const b = await join_(honest);
  expect(hub.pick(MODEL)).toBe(b.m.hotkey);
  expect(hub.pick(MODEL,undefined,undefined,new Set([a.m.hotkey]))).toBe(a.m.hotkey);
}, 15_000);

test('public demand counts distinct served jobs in completed UTC hours and excludes the open hour', async () => {
  const hour = 3600000, end = Math.floor(clock / hour) * hour;
  const at = new Date(end - hour);
  await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd,created_at) VALUES
    ('a','private-key-a','m/a',1,0,${at}),('b','private-key-b','m/a',1,0,${at}),
    ('c','private-key-a','m/b',1,0,${at}),('d','private-key-b','m/b',1,0,${new Date(end)}),
    ('old','private-key-b','m/b',1,0,${new Date(end - 32*24*hour)})`;
  const response = await fetch(base + '/v1/subnet/leaderboard?view=demand');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({end, rows:[
    {at:end-hour,model:'m/a',requests:2},{at:end-hour,model:'m/b',requests:1},
  ]});
});

test('open miner without device evidence keeps admission, routing and epoch weight', async()=>{
  const events:string[]=[];
  hub['o'].openDevicePilot=new OpenDevicePilot(null,async()=>new Set(hub.hotkeys()),async()=>{throw Error('unexpected verifier call');},
    (_key,_model,event)=>events.push(event));
  try {
    const {m,verdict}=await join_({...honest,tier:'open',openGpuEvidence:[]});
    expect(verdict.type).toBe('admit');
    const job='unattested-open-job';
    const res=await chat(msg,INTERNAL,'open',job);
    expect(res.status).toBe(200);
    await res.text();
    expect(events).toContain('single_gpu_evidence_unavailable');
    await settle(job,1);
    await hub.liveness(m.hotkey);
    const checks=await sql`SELECT kind,ok FROM subnet_checks WHERE hotkey=${m.hotkey}`;
    expect(checks.every((c:{ok:boolean})=>c.ok)).toBe(true);
    const epoch=epochs.current();
    const end=new Epochs(sql,'22'.repeat(32),132,360,'OWNER',()=>clock+5_000_000,epoch);
    const result=JSON.parse((await end.close(epoch)).payload);
    expect(result.weights).toEqual([{hotkey:m.hotkey,weight:1}]);
  } finally { hub['o'].openDevicePilot=undefined; }
});

test('signed miners use registry ownership for routing and verifier independence',async()=>{
  const original = hub['o'].isRegistered;
  try {
    hub['o'].isRegistered = () => ({owner:'chain-owner'});
    const a = await join_({seed:'qwen-real',tier:'open'});
    const sibling = await join_({seed:'qwen-real',tier:'open'});
    hub['o'].isRegistered = () => ({owner:'independent-owner'});
    const peer = await join_({seed:'qwen-real',tier:'open'});
    hub['o'].allowSameIpPeers = true;
    expect(hub.ownerOf(a.m.hotkey)).toBe('chain-owner');
    expect(hub.ownerOf(sibling.m.hotkey)).toBe('chain-owner');
    expect(hub.peers(MODEL,a.m.hotkey,'open')).toEqual([peer.m.hotkey]);
  } finally {
    hub['o'].isRegistered = original;
    hub['o'].allowSameIpPeers = false;
  }
});

test('a miner that ends a customer stream with no chunk has not served it: 429, nothing credited', async () => {
  await join_({ ...honest, emptyOnTraffic: true });
  const r = await chat(msg);
  expect(r.status).toBe(429);
  expect((await sql`SELECT count(*)::int AS n FROM subnet_served`)[0].n).toBe(0);
});
test('malformed tool calls, junk logprobs and extra choices are dropped, not delivered or billed', async () => {
  await join_({ ...honest, junkOnTraffic: true });
  const tools = [{ type: 'function', function: { name: 'f', parameters: {} } }];
  const withTools = await (await chat({ ...msg, tools })).json();
  expect(withTools.choices).toHaveLength(1);
  expect(withTools.choices[0].message.content).toBe('ok');
  expect(withTools.choices[0].message.tool_calls).toEqual([{ id: 'call_ok', type: 'function', function: { name: 'f', arguments: '{}' } }]);
  expect(withTools.usage.completion_tokens).toBeLessThan(10);     // not the 4000-byte second choice or the 1000-byte bogus call
  expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'function')).toBe(false);
  const plain = await (await chat(msg)).json();                    // no tools offered: tool calls are neither delivered nor billed
  expect(plain.choices[0].message.tool_calls).toBeUndefined();
  expect(plain.usage.completion_tokens).toBeLessThan(4);
  const streamed = await (await chat({ ...msg, stream: true, logprobs: true, top_logprobs: 1 })).text();
  const events = streamed.split('\n\n').filter(e => e.startsWith('data: {')).map(e => JSON.parse(e.slice(6)));
  expect(events.every(e => e.choices.every((c: any) => c.index === 0))).toBe(true);
  expect(events[0].choices[0].logprobs.content).toEqual([{ token: 'ok', logprob: -0.1, top_logprobs: [{ token: 'ok', logprob: -0.1 }] }]);
  expect(events[0].choices[0].delta.tool_calls).toBeUndefined();
});

/*
 * C-1 regression suite. A miner is billed only for output the customer receives; a billed reply of 8+ tokens
 * carries logprobs a spot check can read (else missing_logprobs); a stream that generated nothing is not served.
 * Every attack runs streaming and non-streaming.
 */
const c1Tools = [{ type: 'function', function: { name: 'f', parameters: {} } }];
const lpEntry = (token = 'w') => ({ token, logprob: -0.5, top_logprobs: [{ token, logprob: -0.5 }, { token: 'z', logprob: -2 }] });
const lps = (n: number) => ({ content: Array.from({ length: n }, () => lpEntry()) });
const ch = (choice: object, extra: object = {}) => ({ choices: [{ index: 0, finish_reason: null, ...choice }], ...extra });
/** Everything the customer can see of a reply, as text, and how many tool calls it had. */
async function received(r: Response, stream: boolean) {
  if (!stream) {
    const j = await r.json(), m = j.choices?.[0]?.message ?? {};
    const calls = (m.tool_calls ?? []) as any[];
    const text = [m.content, m.reasoning, m.reasoning_content, m.refusal].filter(x => typeof x === 'string').join('')
      + calls.map(c => (c.function?.name ?? '') + (c.function?.arguments ?? '')).join('');
    return { text, calls: calls.length, usage: j.usage };
  }
  const events = (await r.text()).split('\n\n').filter(e => e.startsWith('data: {')).map(e => JSON.parse(e.slice(6)));
  let text = ''; const idx = new Set<number>();
  for (const e of events) for (const c of e.choices ?? []) {
    const d = c.delta ?? {};
    for (const k of ['content', 'reasoning', 'reasoning_content', 'refusal']) if (typeof d[k] === 'string') text += d[k];
    for (const t of d.tool_calls ?? []) { idx.add(t.index); text += (t.function?.name ?? '') + (t.function?.arguments ?? ''); }
  }
  return { text, calls: idx.size, usage: events.find(e => e.usage)?.usage };
}
/** The most a reply may be billed for what was received (no tokenizer in tests: bytes/4 with the text allowance). */
const ceiling = (text: string, calls: number) => { const d = Math.ceil(Buffer.byteLength(text) / 4); return Math.ceil(d * 1.5) + 16 + 16 * calls; };
const missingRecorded = async () => (await sql`SELECT count(*)::int AS n FROM subnet_checks WHERE detail='missing_logprobs'`)[0].n;

const billingAttacks: [string, (body: any) => object[]][] = [
  ['refusal text', () => [ch({ delta: { content: 'hi', refusal: 'R'.repeat(4000) }, logprobs: lps(256) }), ...Array.from({ length: 6 }, () => ch({ delta: {}, logprobs: lps(256) }))]],
  ['content as an array of parts', () => [ch({ delta: { content: [{ type: 'text', text: 'A'.repeat(4000) }] }, logprobs: lps(256) }), ...Array.from({ length: 6 }, () => ch({ delta: {}, logprobs: lps(256) }))]],
  ['message instead of delta', () => [ch({ message: { content: 'M'.repeat(4000) }, logprobs: lps(256) }), ...Array.from({ length: 6 }, () => ch({ delta: {}, logprobs: lps(256) }))]],
  ['legacy text field', () => [ch({ text: 'T'.repeat(4000), logprobs: lps(256) }), ...Array.from({ length: 6 }, () => ch({ delta: {}, logprobs: lps(256) }))]],
  ['delta and message both', () => [ch({ delta: { content: 'hi' }, message: { content: 'M'.repeat(4000) }, logprobs: lps(256) })]],
  ['legacy function_call', () => [ch({ delta: { content: 'hi', function_call: { name: 'f', arguments: 'F'.repeat(4000) } }, logprobs: lps(256) })]],
  ['tool call without tools offered', () => [ch({ delta: { content: 'hi', tool_calls: [{ index: 0, function: { name: 'f', arguments: 'X'.repeat(4000) } }] }, logprobs: lps(256) })]],
  ['second choice', () => [{ choices: [{ index: 0, delta: { content: 'hi' }, logprobs: lps(2) }, { index: 1, delta: { content: 'S'.repeat(4000) }, logprobs: lps(256) }] }]],
  ['non-string content', () => [ch({ delta: { content: { text: 'O'.repeat(4000) } }, logprobs: lps(256) }), ch({ delta: { content: 12345 }, logprobs: lps(256) })]],
  ['reasoning in both fields', () => [ch({ delta: { reasoning: 'r'.repeat(400), reasoning_content: 'q'.repeat(400) }, logprobs: lps(256) })]],
  ['many tool calls with one-letter names', (b: any) => b.tools ? [ch({ delta: { tool_calls: Array.from({ length: 64 }, (_, i) => ({ index: i, function: { name: 'f', arguments: '' } })) }, logprobs: lps(256) }),
    ...Array.from({ length: 4 }, () => ch({ delta: {}, logprobs: lps(256) }))] : [ch({ delta: { content: 'hi' }, logprobs: lps(1) })]],
  ['tool name repeated in every chunk', (b: any) => b.tools ? Array.from({ length: 40 }, () => ch({ delta: { tool_calls: [{ index: 0, function: { name: 'f' } }] }, logprobs: lps(40) }))
    : [ch({ delta: { content: 'hi' }, logprobs: lps(1) })]],
];
for (const [name, script] of billingAttacks) for (const stream of [false, true]) for (const withTools of [false, true])
  test(`C-1 billing: ${name} (${stream ? 'stream' : 'non-stream'}${withTools ? ', tools offered' : ''}) is billed only for what the customer received`, async () => {
    await join_({ ...honest, scriptOnTraffic: script });
    const r = await chat({ ...msg, max_tokens: 30000, stream, ...(withTools ? { tools: c1Tools } : {}) });
    if (r.status === 429) {                                           // nothing deliverable at all: not served, not credited
      await r.text();
      expect((await sql`SELECT count(*)::int AS n FROM subnet_served`)[0].n).toBe(0);
      return;
    }
    expect(r.status).toBe(200);
    const got = await received(r, stream);
    expect(got.text.length).toBeGreaterThan(0);
    expect(got.usage.completion_tokens).toBeLessThanOrEqual(ceiling(got.text, got.calls));
  });

const emptyStreams: [string, object[]][] = [
  ['no chunk', []],
  ['an empty choices array', [{ choices: [] }]],
  ['a role-only chunk', [ch({ delta: { role: 'assistant' } })]],
  ['a finish-only chunk', [ch({ delta: {}, finish_reason: 'stop' })]],
  ['usage only', [{ choices: [], usage: { prompt_tokens: 50000, completion_tokens: 1000000 } }]],
  ['role, logprobs without text, finish', [ch({ delta: { role: 'assistant' } }), ch({ delta: {}, logprobs: lps(200) }), ch({ delta: {}, finish_reason: 'length' })]],
  ['empty strings', [ch({ delta: { content: '', reasoning: '' }, logprobs: lps(5) }), ch({ delta: { content: '' }, finish_reason: 'stop' })]],
  ['undeliverable fields only', [ch({ message: { content: 'M'.repeat(100) } }), ch({ text: 'T'.repeat(100) }), ch({ delta: { refusal: 5 } })]],
];
for (const [name, chunks] of emptyStreams) for (const stream of [false, true])
  test(`C-1 empty stream: ${name} (${stream ? 'stream' : 'non-stream'}) is not served, credited or billed`, async () => {
    await join_({ ...honest, scriptOnTraffic: () => chunks });
    const r = await chat({ ...msg, stream });
    expect(r.status).toBe(429);
    await r.text();
    expect((await sql`SELECT count(*)::int AS n FROM subnet_served`)[0].n).toBe(0);
  });

const dodges: [string, boolean, (body: any) => object[]][] = [
  ['text with no logprobs', false, () => [ch({ delta: { content: 'word '.repeat(40) } })]],
  ['text with junk logprob entries', false, () => [ch({ delta: { content: 'word '.repeat(40) }, logprobs: { content: Array.from({ length: 200 }, () => ({ tok: 'x' })) } })]],
  ['text with logprobs on another choice', false, () => [{ choices: [{ index: 0, delta: { content: 'word '.repeat(40) } }, { index: 1, delta: {}, logprobs: lps(200) }] }]],
  ['a tool call with no logprobs', true, () => [ch({ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: JSON.stringify({ q: 'x'.repeat(300) }) } }] } })]],
  ['reasoning only, no logprobs', false, () => [ch({ delta: { reasoning: 'think '.repeat(40) } })]],
];
for (const [name, withTools, script] of dodges) for (const stream of [false, true])
  test(`C-1 spot-check dodge: ${name} (${stream ? 'stream' : 'non-stream'}) is flagged missing_logprobs`, async () => {
    const { m } = await join_({ ...honest, scriptOnTraffic: script });
    const r = await chat({ ...msg, max_tokens: 4000, stream, ...(withTools ? { tools: c1Tools } : {}) });
    await r.text();
    await Bun.sleep(50);
    expect(await missingRecorded()).toBe(1);
    expect((await sql`SELECT ok FROM subnet_checks WHERE hotkey=${m.hotkey} AND detail='missing_logprobs'`)[0].ok).toBe(false);
  });

test('C-1 control: an honest reply with logprobs is neither flagged nor over-billed', async () => {
  await join_(honest);
  for (const stream of [false, true]) {
    const r = await chat({ ...msg, stream });
    expect(r.status).toBe(200);
    const got = await received(r, stream);
    expect(got.text.length).toBeGreaterThan(0);
    expect(got.usage.completion_tokens).toBeLessThanOrEqual(ceiling(got.text, got.calls));
  }
  expect(await missingRecorded()).toBe(0);
});

const uncheckables: [string, () => object[]][] = [
  ['a long tool call with one logprob', () => [ch({ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: JSON.stringify({ q: 'x'.repeat(300) }) } }] }, logprobs: lps(1) })]],
  ['short text, then a long tool call, with three logprobs', () => [ch({ delta: { content: 'ok' }, logprobs: lps(3) }),
    ch({ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: 'y'.repeat(400) } }] } })]],
];
for (const [name, script] of uncheckables) for (const stream of [false, true])
  test(`C-1 spot-check dodge: ${name} (${stream ? 'stream' : 'non-stream'}) is delivered but never credited, and not penalized`, async () => {
    const { m } = await join_({ ...honest, scriptOnTraffic: script });
    const r = await chat({ ...msg, max_tokens: 4000, stream, tools: c1Tools });
    expect(r.status).toBe(200); await r.text();
    await Bun.sleep(50);
    expect((await sql`SELECT count(*)::int AS n FROM subnet_served`)[0].n).toBe(0);   // earns nothing at epoch close
    expect(await missingRecorded()).toBe(0);                                          // vLLM 0.27 does this honestly
    expect(hub.miners().find(x => x.hotkey === m.hotkey)?.models).toEqual([MODEL]);   // keeps serving
  });

test('self traffic: a request never reaches a miner linked to the paying account, by hotkey or coldkey', async () => {
  const cold = encodeAddress(new Uint8Array(32).fill(7), 42);
  const a = await join_(honest), b = await join_(honest);
  expect([a.verdict.type, b.verdict.type]).toEqual(['admit', 'admit']);
  hub['byHotkey'].get(a.m.hotkey)!.owner = cold;   // registry owner of miner A
  const send = (avoid: string, job: string) => fetch(base + '/internal/v1/chat/completions', { method: 'POST',
    headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json', 'x-kitani-job-id': job,
      'x-kitani-customer': 'user:attacker', 'x-kitani-avoid-wallets': avoid }, body: JSON.stringify(msg) });
  for (let i = 0; i < 12; i++) expect((await send(cold, 'self_' + i)).status).toBe(200);
  await Bun.sleep(50);
  const served = await sql`SELECT DISTINCT hotkey FROM subnet_served WHERE job_id LIKE 'self_%'`;
  expect(served.map((r: any) => r.hotkey)).toEqual([b.m.hotkey]);
  // Every free miner is linked: the subnet declines (429) and api2 serves the request elsewhere.
  expect((await send(`${cold},${b.m.hotkey}`, 'self_all')).status).toBe(429);
  expect((await send('not-an-address', 'self_bad')).status).toBe(422);
});

test('self traffic: an operator ban disconnects a connected miner and keeps it out of routing', async () => {
  const a = await join_(honest);
  expect(a.verdict.type).toBe('admit');
  try {
    setDatabaseBans([a.m.hotkey], []);
    expect(hub.pick(MODEL)).toBeNull();
    hub.enforceBans();
    await Bun.sleep(50);
    expect(hub.miners().some(x => x.hotkey === a.m.hotkey)).toBe(false);
  } finally { setDatabaseBans([], []); }
});


test('public paid-capacity endpoint is uncached and exposes coverage without private GPU or owner data',async()=>{
  const from=Math.floor(clock/4320000)+40;
  const roster=new PaidRosters(sql,from,4320000,()=>[],()=>clock);
  roster.preview=planRoster(from,[{hotkey:'public-hotkey',owner:'private-owner',gpus:['private-gpu'],model:'qwen/qwen4-35b-a3b',observedSlots:4,requests:100,success:1,p95Seconds:1}],clock);
  deps.paidRosters=roster;
  try {
    const response=await fetch(base+'/v1/subnet/leaderboard?view=capacity');
    expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('no-store');
    const text=await response.text(),body=JSON.parse(text);
    expect(body.from_epoch).toBe(from);expect(body.active).toBeNull();expect(body.preview.ready).toBe(false);
    expect(body.preview.members[0].hotkey).toBe('public-hotkey');
    expect(text).not.toContain('private-owner');expect(text).not.toContain('private-gpu');
  } finally {deps.paidRosters=undefined;}
});

test('out-of-range sampling parameters are refused with a 400 before any miner sees them', async () => {
  const {m} = await join_(honest);
  const before = m.events.filter((f: any) => f.type === 'serve').length;
  for (const bad of [{top_p: 0}, {top_p: 1.5}, {repetition_penalty: 0}, {repetition_penalty: -1}, {temperature: -0.1}, {presence_penalty: 3},
    {frequency_penalty: -2.5}, {top_k: 1.5}, {top_k: -2}, {min_p: 2}, {top_p: 'high'}]) {
    const r = await chat({...msg, ...bad});
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toContain(Object.keys(bad)[0]);
  }
  expect(m.events.filter((f: any) => f.type === 'serve').length).toBe(before);
  expect(hub.supportState(m.hotkey)?.models[0].recent_dispatch).toMatchObject({attempts: 0, errors: 0});
  // Valid edges and nulls still go through.
  expect((await chat({...msg, top_p: 1, repetition_penalty: 1.1, temperature: 0, top_k: -1, min_p: 0, presence_penalty: -2, frequency_penalty: null})).status).toBe(200);
});

test('a 400 that a second miner confirms goes back to the customer and counts against no miner', async () => {
  const a = await join_({...honest, rejectOnTraffic: 400}), b = await join_({...honest, rejectOnTraffic: 400}), c = await join_({...honest, rejectOnTraffic: 400});
  for(const {m} of [a,b,c]) hub['byHotkey'].get(m.hotkey)!.owner=m.hotkey;
  const r = await chat(msg);
  expect(r.status).toBe(400);
  expect((await r.json()).error.message).toContain('rejected the request parameters');
  const states = [a, b, c].map(x => hub.supportState(x.m.hotkey)?.models[0].recent_dispatch);
  expect(states.reduce((n, s: any) => n + s.errors, 0)).toBe(0);
  expect(states.reduce((n, s: any) => n + s.attempts, 0)).toBe(0);
  // Retried on exactly one other miner, not all three.
  const served = [a, b, c].map(x => x.m.events.filter((f: any) => f.type === 'serve' && f.body.messages.at(-1).content === 'hello there').length);
  expect(served.reduce((n, k) => n + k, 0)).toBe(2);
});

test('a 400 that another miner serves counts as a dispatch failure for the miner that refused', async () => {
  const bad = await join_({...honest, rejectOnTraffic: 400}), down = await join_({...honest, rejectOnTraffic: 500}), good = await join_(honest);
  // Route the next request to this miner first; later picks are the hub's own.
  const first = (hotkey: string) => { const spy = spyOn(hub, 'pick'); spy.mockImplementation((() => { spy.mockRestore(); return hotkey; }) as any); };
  first(bad.m.hotkey);
  expect((await chat(msg)).status).toBe(200);          // served by another miner
  expect(hub.supportState(bad.m.hotkey)?.models[0].recent_dispatch).toMatchObject({attempts: 1, errors: 1});
  // A real fault (5xx) is still counted as before.
  // The first request may already have retried the 500 miner before reaching the healthy one.
  const prior=hub.supportState(down.m.hotkey)!.models[0]!.recent_dispatch;
  first(down.m.hotkey);
  expect((await chat(msg)).status).toBe(200);
  expect(hub.supportState(down.m.hotkey)?.models[0].recent_dispatch).toMatchObject({attempts: prior.attempts+1, errors: prior.errors+1});
  expect(hub.supportState(good.m.hotkey)?.models[0].recent_dispatch).toMatchObject({errors: 0});
});

test('a lone miner returning 400 with no one to confirm it is charged the failure', async () => {
  const {m} = await join_({...honest, rejectOnTraffic: 422});
  expect((await chat(msg)).status).toBe(429);
  expect(hub.supportState(m.hotkey)?.models[0].recent_dispatch).toMatchObject({attempts: 1, errors: 1});
});


test('free route skips due miners, preserves eligible paid capacity, and never credits free work', async () => {
  await sql`INSERT INTO models(id,context_length) VALUES(${FREE_MODEL},32768)`;
  const {m}=await join_({...honest,slots:1},[FREE_MODEL]);
  const body={...msg,model:FREE_MODEL};
  const free=()=>fetch(base+'/internal/v1/free/chat/completions',{method:'POST',
    headers:{authorization:'Bearer '+INTERNAL,'content-type':'application/json','x-kitani-job-id':'free-test'},body:JSON.stringify(body)});
  deps.freeEligible=()=>false;
  const before=m.events.filter(f=>f.type==='serve').length;
  expect((await free()).status).toBe(429);
  expect(m.events.filter(f=>f.type==='serve')).toHaveLength(before);
  deps.freeEligible=()=>true;
  const oversized=await fetch(base+'/internal/v1/free/chat/completions',{method:'POST',
    headers:{authorization:'Bearer '+INTERNAL,'content-type':'application/json','x-kitani-job-id':'free-over',
      'x-kitani-input-reserved':'1','x-kitani-check-prompt-limit':'1'},body:JSON.stringify(body)});
  expect(oversized.status).toBe(429);
  expect(m.events.filter(f=>f.type==='serve')).toHaveLength(before);
  expect((await free()).status).toBe(200);
  expect(await sql`SELECT job_id FROM subnet_served WHERE job_id='free-test'`).toHaveLength(0);
  expect((await chat(body,INTERNAL,undefined,'paid-test')).status).toBe(200);
  expect(await sql`SELECT job_id FROM subnet_served WHERE job_id='paid-test'`).toHaveLength(1);
});

test('a paid request cancels an in-flight free request on a saturated miner',async()=>{
  await sql`INSERT INTO models(id,context_length) VALUES(${FREE_MODEL},32768)`;
  const behavior={...honest,slots:1,stall:false};
  const {m}=await join_(behavior,[FREE_MODEL]);
  const n=m.events.filter(f=>f.type==='serve').length;
  deps.freeEligible=()=>true;
  behavior.stall=true;
  const body={...msg,model:FREE_MODEL};
  const free=fetch(base+'/internal/v1/free/chat/completions',{method:'POST',headers:{authorization:'Bearer '+INTERNAL,
    'content-type':'application/json','x-kitani-job-id':'free-held'},body:JSON.stringify(body)});
  for(let i=0;i<60 && m.events.filter(f=>f.type==='serve').length===n;i++)await Bun.sleep(5);
  expect(m.events.filter(f=>f.type==='serve').length).toBe(n+1);
  behavior.stall=false;
  expect((await chat(body,INTERNAL,undefined,'paid-priority')).status).toBe(200);
  expect((await free).status).toBe(429);
  const rows=await sql`SELECT job_id FROM subnet_served WHERE job_id IN ('free-held','paid-priority')`;
  expect(rows).toHaveLength(1); expect(rows[0]?.job_id).toBe('paid-priority');
});

test('moderation is internal, bounded and returns only a decision for each supplied text',async()=>{
  let calls=0;
  deps.moderateFreeBatch=async input=>{calls++;return input.map(()=>false);};
  const send=(input:unknown,token=INTERNAL)=>fetch(base+'/internal/v1/free/moderations',{method:'POST',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({input})});
  try{
    expect((await send(['hello'],'wrong')).status).toBe(401);
    expect((await send(Array(9).fill('hello'))).status).toBe(422);
    expect((await send(['x'.repeat(6001)])).status).toBe(422);
    const ok=await send(['hello']);
    expect(ok.status).toBe(200);expect(await ok.json()).toEqual({blocked:[false]});expect(calls).toBe(1);
    deps.moderateFreeBatch=async()=>{throw new ModerationOutage('quota')};
    expect(await (await send(['a','b'])).json()).toEqual({blocked:[false,false],skipped:true});
    deps.moderateFreeBatch=async()=>[true];
    expect(await (await send(['a'])).json()).toEqual({blocked:[true]});
  }finally{deps.moderateFreeBatch=undefined;}
});

test('per-miner context limits filter dispatch and reject an oversized request before dispatch', async () => {
  const small = await join_({...honest, contextLimit:32});
  const large = await join_({...honest, contextLimit:512});
  const count = (m: typeof small.m) => m.events.filter((f: any) => f.type==='serve').length;
  const initial = count(small.m);
  expect((await chat({...msg, max_tokens:128})).status).toBe(200);
  expect(count(small.m)).toBe(initial);
  const largeCount = count(large.m);
  const r = await chat({...msg, max_tokens:1024});
  expect(r.status).toBe(400);
  expect((await r.json()).error.code).toBe('context_length_exceeded');
  expect(count(large.m)).toBe(largeCount);
});
test('an unsupported context claim cannot hide a refusal when a peer serves the request', async () => {
  const {m} = await join_({...honest, rejectOnTraffic:'400:context_length'});
  await join_(honest);
  const pick=spyOn(hub,'pick');
  pick.mockImplementationOnce(()=>m.hotkey);
  try {
    expect((await chat(msg)).status).toBe(200);
    expect(hub.qualificationQuality(m.hotkey,MODEL)).toMatchObject({attempts:1, failed:1});
  } finally {pick.mockRestore();}
});

test('paid launch is automatic, never verified or rewarded, and ends on the same socket',async()=>{
  const model='new/launch',old=deps.tokenizers;
  let active=true;
  hub['o'].launchOpen=id=>id===model && active;
  deps.tokenizers=new Map([[model,{count:(s:string)=>s.length}]]);
  try {
    const {m,verdict}=await join_({...honest,tier:'open'},[model]);
    expect(verdict.provisional).toBe(true);
    expect(hub.models()).not.toContain(model);
    expect(hub.loadTestView().some(v=>v.hotkey===m.hotkey)).toBe(false);
    expect(hub.pickLaunch(model,5,new Set([m.hotkey]))).toBeNull();
    const request=(path='',tier='open')=>fetch(base+'/internal/v1/'+path+'chat/completions',{method:'POST',
      headers:{authorization:'Bearer '+INTERNAL,'content-type':'application/json','x-kitani-job-id':'launch-job',
        'x-kitani-tier':tier},body:JSON.stringify({...msg,model})});
    deps.defaultTier='open';
    const automatic=await chat({...msg,model});
    expect(automatic.status).toBe(200);
    await automatic.text();
    expect((await request('zdr/')).status).toBe(429);
    expect((await request('free/')).status).toBe(403);
    expect((await request('','private')).status).toBe(429);
    const response=await request();
    expect(response.status).toBe(200);
    expect(response.headers.get('x-kitani-verification')).toBe('unverified');
    await response.json();
    expect((await sql`SELECT * FROM subnet_served WHERE job_id='launch-job'`).length).toBe(0);
    active=false;
    expect((await request()).status).toBe(429);
  } finally {
    delete hub['o'].launchOpen;deps.tokenizers=old;
  }
});

test('launch windows close by age or two proven miners with 100 completed paid jobs each',async()=>{
  const {launchUntil}=await import('../src/launch');
  const start=Date.now();
  await sql`UPDATE models SET status='public',created_at=${new Date(start).toISOString()} WHERE id=${MODEL}`;
  expect(await launchUntil(sql,MODEL,start)).toBe(start+604800000);
  expect(await launchUntil(sql,MODEL,start+604800000)).toBe(0);
  for(const key of ['first','second']){
    await sql`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
      VALUES(${key},${MODEL},now(),true,4,1,1,4,'hardware','pass','[]','[]')`;
    await sql`INSERT INTO jobs(id,status,charged_cost_usd) SELECT ${key}::text||i,'completed',0.001 FROM generate_series(1,100) i`;
    await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd) SELECT ${key}::text||i,${key},${MODEL},1,0 FROM generate_series(1,100) i`;
    expect(await launchUntil(sql,MODEL,start)).toBe(key==='first'?start+604800000:0);
  }
});

test('launch ZDR requires current approval, excludes unapproved peers and fails closed on retry',async()=>{
  const model='new/zdr', old=deps.tokenizers, registration=hub['o'].isRegistered;
  hub['o'].launchOpen=id=>id===model;
  hub['o'].isRegistered=()=>({owner});
  deps.tokenizers=new Map([[model,{count:(s:string)=>s.length}]]);
  const send=()=>fetch(base+'/internal/v1/zdr/chat/completions',{method:'POST',
    headers:{authorization:'Bearer '+INTERNAL,'content-type':'application/json','x-kitani-job-id':'launch-zdr-'+ ++jobSeq},
    body:JSON.stringify({...msg,model})});
  try {
    const {m}=await join_({...honest,tier:'open'},[model]);
    const other=(await join_({...honest,tier:'open'},[model])).m;
    const owners={ [m.hotkey]:owner,[other.hotkey]:owner };
    deps.zdrPolicy=new DatabaseZdrPolicy(sql,async()=>({owners,block:100,synced_at:Date.now()/1000+0.2}));
    expect((await send()).status).toBe(429);
    await enableZdr(sql,m.hotkey,owner);
    const res=await send();
    expect(res.status).toBe(200);
    expect(res.headers.get('x-kitani-zdr')).toBe('true');
    expect(res.headers.get('x-kitani-verification')).toBe('unverified');
    await res.text();
    owners[m.hotkey]=nextOwner;
    expect((await send()).status).toBe(429);
    deps.zdrPolicy={approvedHotkeys:async()=>{throw Error('unavailable')}};
    expect((await send()).status).toBe(429);
    const bad=(await join_({...honest,tier:'open',emptyOnTraffic:true},[model])).m;
    let reads=0;
    deps.zdrPolicy={approvedHotkeys:async()=>new Set(++reads===1?[bad.hotkey]:[])};
    expect((await send()).status).toBe(429);
    expect(reads).toBe(2);
    expect(other.events.some(e=>e.type==='serve')).toBe(false);
  } finally {
    delete hub['o'].launchOpen;hub['o'].isRegistered=registration;deps.tokenizers=old;deps.zdrPolicy=undefined;
  }
});

test('1214 signed open session waits for matching SSH, promotes via fingerprint and loses routing on failure',async()=>{
  const {DS1214}=await import('../src/deepseek1214');
  const miner={...honest,tier:'open',gpuWorkDevices:4,deviceCountOnly:true,contextLimit:131072};
  const o=hub['o'];
  let proof=0;
  o.gpuWorkPilot=new GpuWorkPilot(MODEL,()=>{});
  o.launchOpen=id=>id===DS1214;
  o.deepSeekReady=(_,n)=>n===proof;
  try {
    expect((await join_({...miner,contextLimit:1048577},[DS1214])).verdict.type).toBe('deny');
    const missing=await join_({...miner,gpuWorkDevices:undefined},[DS1214]);
    proof=4;hub.reconcileDeepSeek();
    expect(hub.deepSeekStatus(missing.m.hotkey)).toBe('missing_device_count');
    expect(hub.pickLaunch(DS1214,1)).toBeNull();
    proof=0;
    const {m,verdict}=await join_(miner,[DS1214]);
    expect(verdict.provisional).toBe(true);
    expect(hub.hardwareView().some(v=>v.hotkey===m.hotkey)).toBe(true);
    for(const count of [0,8]){
      proof=count;hub.reconcileDeepSeek();
      expect(hub.deepSeekStatus(m.hotkey)).toBe(count ? 'device_count_mismatch' : 'awaiting_ssh');
      expect(hub.pickLaunch(DS1214,1)).toBeNull();
      expect(()=>hub.serve(m.hotkey,{model:DS1214},undefined,undefined,'paid',true)).toThrow();
      expect(hub.loadTestView().some(v=>v.hotkey===m.hotkey)).toBe(false);
    }
    o.fingerprints.set(DS1214,makeFingerprint(DS1214,honest.seed));
    proof=4;hub.reconcileDeepSeek();
    for(let i=0;i<100 && hub.deepSeekStatus(m.hotkey)!=='verified';i++) await Bun.sleep(10);
    expect(hub.miners().find(v=>v.hotkey===m.hotkey)?.models).toEqual([DS1214]);
    expect(hub.pick(DS1214,new Set(['open']))).toBe(m.hotkey);
    proof=0;hub.reconcileDeepSeek();
    expect(hub.pick(DS1214,new Set(['open']))).toBeNull();
    expect(hub.pickLaunch(DS1214,1)).toBeNull();
  } finally {
    o.fingerprints.delete(DS1214);delete o.gpuWorkPilot;delete o.launchOpen;delete o.deepSeekReady;
  }
});

test('mixed input refusals are corroborated on exhaustion, even across a server error',async()=>{
  const miners=await Promise.all([400,500,422].map(rejectOnTraffic=>join_({...honest,rejectOnTraffic})));
  for(const {m} of miners) hub['byHotkey'].get(m.hotkey)!.owner=m.hotkey;
  const order=miners.map(x=>x.m.hotkey);
  const pick=spyOn(hub,'pick').mockImplementation(()=>order.shift()??null);
  try {
    expect((await chat(msg)).status).toBe(400);
    expect(miners.map(({m})=>hub.qualificationQuality(m.hotkey,MODEL).failed)).toEqual([0,1,0]);
  } finally {pick.mockRestore();}
});

test('successful third dispatch leaves both differing refusals chargeable',async()=>{
  const miners=await Promise.all([400,422,undefined].map(rejectOnTraffic=>join_({...honest,rejectOnTraffic,rejectionFields:{reason:'invalid_parameter',parameter:'stop'}})));
  const order=miners.map(x=>x.m.hotkey);
  const pick=spyOn(hub,'pick').mockImplementation(()=>order.shift()??null);
  try {
    expect((await chat(msg)).status).toBe(200);
    expect(miners.map(({m})=>hub.qualificationQuality(m.hotkey,MODEL).failed)).toEqual([1,1,0]);
    const report=hub.miners().find(m=>m.hotkey===miners[0].m.hotkey)!.dispatch_qualification[MODEL];
    expect(report.upstream_400).toEqual([{reason:'invalid_parameter',parameter:'stop',count:1}]);
  } finally {pick.mockRestore();}
});

test('all miners returning 500 still count individually',async()=>{
  const miners=await Promise.all([1,2,3].map(()=>join_({...honest,rejectOnTraffic:500})));
  expect((await chat(msg)).status).toBe(429);
  expect(miners.map(({m})=>hub.qualificationQuality(m.hotkey,MODEL).failed)).toEqual([1,1,1]);
});


test('stop limit rejects before routing across paid, free and ZDR and preserves valid sequences', async () => {
  const {m} = await join_(honest);
  const before = m.events.length;
  const four = ['end', '🚀', '\n', '  '];
  for (const route of ['', 'zdr/', 'free/', 'free/zdr/']) {
    const response = await fetch(base + '/internal/v1/' + route + 'chat/completions', {
      method: 'POST', headers: {authorization: 'Bearer ' + INTERNAL, 'content-type': 'application/json',
        'x-kitani-job-id': 'job_' + ++jobSeq},
      body: JSON.stringify({...msg, stream: true, stop: [...four, 'private-sequence']}),
    });
    expect(response.status).toBe(400);
    const body = await response.text();
    expect(body).toContain('at most 4');
    expect(body).not.toContain('private-sequence');
    expect(JSON.parse(body).error.retryable).toBe(false);
  }
  expect(m.events.length).toBe(before);
  expect(hub.qualificationQuality(m.hotkey, MODEL)).toMatchObject({attempts:0, failed:0});
  for (const stop of [four, 'one']) {
    expect((await chat({...msg, stop})).status).toBe(200);
    expect(m.events.filter(f=>f.type==='serve').at(-1).body.stop).toEqual(stop);
  }
});

test('malformed generation requests never consume a dispatch or change qualification',async()=>{
  const {m}=await join_(honest);
  const before=m.events.length;
  for(const patch of [{stop:['ok','']},{stop:42},{stop:'\uD800'},{stop:['ok',null]},{seed:1.5},{logprobs:'no'},{top_logprobs:21},
    {logit_bias:{abc:1}},{logit_bias:{123:'wrong'}},{parallel_tool_calls:1},
    {tools:[{type:'function',function:{name:' ',parameters:[]}}]},{tool_choice:'required'},
    {tool_choice:{type:'function',function:{name:'missing'}}},{response_format:{type:'json_schema',json_schema:{}}}])
    expect((await chat({...msg,...patch})).status).toBe(400);
  expect(m.events.length).toBe(before);
  expect(hub.qualificationQuality(m.hotkey,MODEL)).toMatchObject({attempts:0,failed:0});
  expect((await chat({...msg,stop:['end'],seed:0,logprobs:true,top_logprobs:20,logit_bias:{42:1},
    tools:[{type:'function',function:{name:'go',parameters:{type:'object'}}}],
    tool_choice:{type:'function',function:{name:'go'}},response_format:{type:'json_object'}})).status).toBe(200);
});

test('two hotkeys under one coldkey cannot excuse each other’s HTTP 400s',async()=>{
  const miners=await Promise.all([1,2].map(()=>join_({...honest,rejectOnTraffic:400})));
  for(const {m} of miners) hub['byHotkey'].get(m.hotkey)!.owner=owner;
  expect((await chat(msg)).status).toBe(429);
  for(const {m} of miners) expect(hub.qualificationQuality(m.hotkey,MODEL).failed).toBe(1);
});

test('retry prefers an independent registered owner and accepts context corroboration from a legacy peer',async()=>{
  const a=await join_({...honest,rejectOnTraffic:'400:context_length'}), b=await join_(honest), c=await join_({...honest,rejectOnTraffic:400});
  for(const {m} of [a,b]) hub['byHotkey'].get(m.hotkey)!.owner=owner;
  hub['byHotkey'].get(c.m.hotkey)!.owner=nextOwner;
  const pick=spyOn(hub,'pick');
  pick.mockImplementationOnce(()=>a.m.hotkey);
  try {
    expect((await chat(msg)).status).toBe(400);
    for(const {m} of [a,b,c]) expect(hub.qualificationQuality(m.hotkey,MODEL).attempts).toBe(0);
  } finally {pick.mockRestore();}
});

test('400 diagnostics are projected before logging and cannot change the corroboration rule',async()=>{
  const rows:unknown[]=[];
  deps.audit400=(row,result)=>rows.push({...row,result});
  try {
    for(const rejectionFields of [{reason:'invalid_schema',parameter:'tools'},{reason:'PRIVATE',parameter:'PRIVATE'}]){
      const {m}=await join_({...honest,rejectOnTraffic:400,rejectionFields});
      hub['byHotkey'].get(m.hotkey)!.owner=m.hotkey;
    }
    const response=await chat({...msg,messages:[{role:'user',content:'PRIVATE'}]});
    expect(response.status).toBe(400);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(expect.objectContaining({result:'client_rejection',reason:'invalid_schema',parameter:'tools',source:'miner'}));
    expect(rows).toContainEqual(expect.objectContaining({result:'client_rejection',reason:'unknown',parameter:'unknown',source:'unknown'}));
    expect(JSON.stringify(rows)).not.toContain('PRIVATE');
  } finally {deps.audit400=undefined;}
});

test('reject invalid Unicode across the payload before dispatch, preserving valid Unicode',async()=>{
  const {m}=await join_(honest);
  const before=m.events.length;
  for(const bad of [{messages:[{role:'user',content:'\ud800'}]},{tools:[{type:'function',function:{name:'ok',parameters:{'\udfff':1}}}]}])
    expect((await chat({...msg,...bad})).status).toBe(400);
  expect(m.events.length).toBe(before);
  expect((await chat({...msg,messages:[{role:'user',content:'hi 😀'}]})).status).toBe(200);
});

for(const mode of ['independent','owner','host','unknown','mixed','served']) test('shared connector refusals: '+mode,async()=>{
  const miners=[];
  for(let i=0;i<3;i++){
    const connectorError=mode==='unknown'?'other':i===2 && mode==='mixed'?'ConnectError':i===2 && mode==='served'?undefined:'UnicodeEncodeError';
    const {m}=await join_({...honest,connectorError});
    const s=hub['byHotkey'].get(m.hotkey)!;
    s.owner=mode==='owner'?'same':m.hotkey;
    s.ip=mode==='host'?'same':'192.0.2.'+(i+1);
    miners.push(m.hotkey);
  }
  const pick=spyOn(hub,'pick');
  for(const h of miners) pick.mockImplementationOnce(()=>h);
  try {
    expect((await chat(msg)).status).toBe(mode==='served'?200:429);
    for(const [i,h] of miners.entries()){
      const failed=i===2 && mode==='served'?0:1;
      expect(hub.qualificationQuality(h,MODEL)?.failed).toBe(mode==='independent'?0:failed);
      expect(hub.supportState(h)?.models[0].recent_dispatch.errors).toBe(failed);
    }
  }finally{pick.mockRestore();}
});

test('only an isolated 72h SSH or free VRAM failure with proven recovery can resume voting', async () => {
  const at = (hours:number) => new Date(clock-hours*3_600_000);
  const ssh='hardware:ssh_failed', vram='hardware:proof_failed:insufficient_free_vram';
  for (const [id,detail,expected] of [
    ['ssh',ssh,true],['vram',vram,true],['recent',ssh,false],['young',ssh,false],
    ['mixed',ssh+',gpu_claimed_by_another_hotkey',false],['other','hardware:ssh_timeout',false],
    ['spot',ssh,false],['repeat',vram,false],['admission',ssh,false],
    ['early',ssh,false],['close',ssh,false],['unverified',ssh,false],
  ] as const) {
    const h='recover-'+id;
    await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail,created_at) VALUES
      (${h},1,'liveness',true,'pass',${at(id==='young'?120:192)}),
      (${h},1,'hardware',false,${detail},${at(id==='recent'?71.99:72)}),
      (${h},1,'hardware',true,'hardware:pass',${at(id==='early'?74:id==='close'?1.5:2)}),
      (${h},1,'hardware',true,'hardware:pass',${at(1)}),
      (${h},1,'verify',true,${id==='admission'?'admission:pass':'pass'},${at(id==='unverified'?73:3)})`;
    if (id==='spot'||id==='repeat') await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail,created_at)
      VALUES (${h},1,${id==='spot'?'spot':'hardware'},false,${id==='spot'?'verifiers_confirmed_mismatch':ssh},${at(96)})`;
    expect([id,await epochs.eligible(h)]).toEqual([id,expected]);
  }
});
