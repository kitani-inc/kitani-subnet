import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import {
  CLASS_UNITS, LOAD, LoadTester, launchGap, independentPair, crossClassReplay, comparableWitness, corroboratePeer, supportsNegativeVerdict, replayLoadBatch, alignLoadReplay, ceilingUnits, evaluateLevel, hardwareKey, ladder, parseTable, provenAt, provenLevel, provenUnits,
  type LoadTestHub, type LoadTestMiner, type Referee, type ReplayBatch, type StreamResult,
} from '../src/load-test';
import { memberCap, planRosterV2, rosterScoresV2, sizeTargets, unitsFor, validateV2, type TierTarget, type V2Candidate } from '../src/emissions-v2';
import { initializeTestDatabase, testDatabase } from './db';

const QWEN = 'qwen/qwen4-35b-a3b', GLM = 'z-ai/glm-5.3-flash-uncensored';
const epoch = 460_000, ms = 4_320_000;

test('GPU-class ceilings: 5090 = 1 unit, PRO 6000 = 2, B200/B300 = 4; unknown classes add nothing', () => {
  expect(ceilingUnits(['rtx5090'])).toBe(1);
  expect(ceilingUnits(['rtxpro6000'])).toBe(2);
  expect(ceilingUnits(['rtxpro5000'])).toBe(1);
  expect(ceilingUnits(['b300'])).toBe(4);
  expect(ceilingUnits(['b200', 'b200'])).toBe(8);
  expect(ceilingUnits(['rtx5090', 'rtx5090', 'rtx5090', 'rtx5090'])).toBe(4);
  expect(ceilingUnits([null, 'mystery'])).toBe(0);
  expect(parseTable('rtx5090:1.5,b300:6', CLASS_UNITS, 'x')).toMatchObject({rtx5090: 1.5, b300: 6, b200: 4});
  expect(() => parseTable('b300:-1', CLASS_UNITS, 'x')).toThrow();
});

test('units = gpuUnits x proven / reference concurrency, at most the class ceiling', () => {
  expect(provenUnits(QWEN, 4, 1)).toBe(1);        // 5090 proving 4 Qwen streams: one unit
  expect(provenUnits(QWEN, 16, 1)).toBe(1);       // more streams than the 5090 ceiling earn nothing extra
  expect(provenUnits(QWEN, 8, 2)).toBe(2);        // PRO 6000 proving 8
  expect(provenUnits(QWEN, 6, 2)).toBe(1.5);
  expect(provenUnits(QWEN, 3, 1)).toBe(0.75);
  expect(provenUnits(GLM, 8, 4)).toBe(4);         // one B300 serving a full GLM position earns all 4 units
  expect(provenUnits(GLM, 4, 4)).toBe(2);
  expect(provenUnits(QWEN, 0, 4)).toBe(0);
  expect(unitsFor(GLM, 8, 4)).toBe(4);
});

test('ladder climbs to min(class ceiling, advertised slots), never past what the hardware class could earn', () => {
  expect(ladder(QWEN, 1, 64)).toEqual([1, 2, 4]);                 // 5090 that advertises 64 is tested only to 4
  expect(ladder(QWEN, 2, 64)).toEqual([1, 2, 4, 6, 8]);
  expect(ladder(QWEN, 4, 64)).toEqual([1, 2, 4, 6, 8, 12, 16]);
  expect(ladder(QWEN, 4, 10)).toEqual([1, 2, 4, 6, 8, 10]);
  expect(ladder(GLM, 4, 64)).toEqual([1, 2, 4, 6, 8]);
  expect(ladder(QWEN, 0, 64)).toEqual([]);
});

test('a level passes only if every stream completes, p95 TTFT is within the bar and the p10 stream meets the decode floor', () => {
  const ok = (ttftMs = 500, decodeTps = 40): StreamResult => ({ok: true, ttftMs, tokens: 96, decodeTps});
  expect(evaluateLevel(4, [ok(), ok(), ok(), ok()], 6000, 20).pass).toBe(true);
  expect(evaluateLevel(4, [ok(), ok(), ok(), {ok: false, ttftMs: Infinity, tokens: 0, decodeTps: 0, reason: 'stream_error'}], 6000, 20))
    .toMatchObject({pass: false, reason: 'stream_error', completed: 3});
  expect(evaluateLevel(2, [ok(7000), ok()], 6000, 20)).toMatchObject({pass: false, reason: 'ttft_above_bar'});
  expect(evaluateLevel(4, [ok(), ok(), ok(), ok(500, 5)], 6000, 20)).toMatchObject({pass: false, reason: 'decode_below_floor'});
  expect(evaluateLevel(4, [ok(), ok()], 6000, 20).pass).toBe(false);
  // A later failure under the group's combined load lowers an earlier pass.
  const r = (level: number, pass: boolean) => ({level, pass, completed: level, p95_ttft_ms: 1, p10_decode_tps: 1});
  expect(provenLevel([r(1, true), r(2, true), r(4, true), r(6, false)])).toBe(4);
  expect(provenLevel([r(1, true), r(2, true), r(4, true), r(4, false)])).toBe(2);
  expect(provenLevel([r(1, false)])).toBe(0);
});

let n = 0;
const cand = (patch: Partial<V2Candidate> = {}): V2Candidate => {
  const i = n++;
  return {hotkey: `hk-${i}`, owner: `owner-${i}`, model: QWEN, gpus: [`gpu-${i}`], zdr: false, observedSlots: 0, provenSlots: 4, ceilingUnits: 1,
    requests: 500, success: 1, p95Seconds: 20, uptime7d: .99, sshPassRate: 1, gpuWorkRate: .9, ttftP95Ms: 1500, ttftMedianMs: 800, latencyBasis: 'us', ...patch};
};
const only = (model: string, primary: number, reserve: number): TierTarget[] =>
  sizeTargets([], undefined, epoch, ms).map(t => t.model === model && t.tier === 'open' ? {...t, primary, reserve} : {...t, primary: 0, reserve: 0});

test('roster fills a group by proven units; a big card fills several positions but a second holder always remains', () => {
  const b300 = cand({provenSlots: 16, ceilingUnits: 4, uptime7d: 1}), p6000 = cand({provenSlots: 8, ceilingUnits: 2}), r5090 = cand({provenSlots: 4, ceilingUnits: 1});
  const t = only(QWEN, 3, 1);                                   // 4 units of Qwen
  const plan = planRosterV2(epoch, t, [r5090, p6000, b300]);
  expect(memberCap(t.find(x => x.model === QWEN && x.tier === 'open')!)).toBe(3);
  expect(plan.members.map(m => [m.hotkey, m.units, m.role, m.slots])).toEqual([[b300.hotkey, 3, 'primary', 12], [p6000.hotkey, 1, 'reserve', 4]]);
  expect(plan.filledUnits).toBe(4);
  expect(validateV2(plan)).toBe(plan);
  // Unproven concurrency never qualifies, whatever the miner advertises or customers once sent.
  expect(planRosterV2(epoch, t, [cand({provenSlots: 0, observedSlots: 64})]).members).toEqual([]);
  // Inflating a member's units past its load-tested level is rejected.
  const forged = structuredClone(plan); forged.members[1].units = 2; forged.members[1].slots = 8; forged.filledUnits = 5;
  expect(() => validateV2(forged)).toThrow();
});

test('a failed unannounced re-test lowers the epoch credit to the level it actually passed; it never raises it', () => {
  const a = cand({provenSlots: 8, ceilingUnits: 2}), b = cand();
  const plan = planRosterV2(epoch, only(QWEN, 2, 1), [a, b]);
  const stats = {[a.hotkey]: {uptime: 1, gated: false}, [b.hotkey]: {uptime: 1, gated: false}};
  const owners = new Map([[a.hotkey, a.owner], [b.hotkey, b.owner]]);
  expect(rosterScoresV2(plan, stats, owners).scores.get(a.hotkey)).toBe(2e6);
  const retest = new Map([[`${a.hotkey}|${QWEN}`, {units: 0.5}], [`${b.hotkey}|${QWEN}`, {units: 4}]]);
  const s = rosterScoresV2(plan, stats, owners, retest).scores;
  expect(s.get(a.hotkey)).toBe(5e5);
  expect(s.get(b.hotkey)).toBe(1e6);                            // a higher later test does not raise published units
  expect(rosterScoresV2(plan, stats, owners, new Map()).scores.size).toBe(0);
});

// ---------- The tester against a simulated fleet ----------

const sql = testDatabase();
beforeAll(async () => { await initializeTestDatabase(sql); });
beforeEach(async () => { await sql`TRUNCATE subnet_load_tests`; });
afterAll(async () => { await sql.end(); });

/** A fake fleet. Each "machine" serves `capacity` concurrent streams at full speed; extra streams decode slowly. */
class Fleet implements LoadTestHub {
  five = false;
  view: LoadTestMiner[] = [];
  machine = new Map<string, string>(); capacity = new Map<string, number>(); active = new Map<string, number>();
  prefillWindowMs = 0; previousStart = -Infinity; serialize = false;
  cheap = new Set<string>(); interrupt?: string; holds: string[] = [];
  add(hotkey: string, o: {machine?: string; capacity: number; advertised?: number; ip?: string; owner?: string; busy?: boolean; model?: string}) {
    const m = o.machine ?? hotkey;
    this.machine.set(hotkey, m); this.capacity.set(m, o.capacity);
    this.view.push({hotkey, ip: o.ip ?? hotkey, owner: o.owner ?? hotkey, busy: false,
      models: [{id: o.model ?? QWEN, max: o.advertised ?? 64, active: o.busy ? 1 : 0, holding: false, verified: true}]});
  }
  loadTestView() { return this.view; }
  async holdForCheck(hotkey: string) { this.holds.push(hotkey); const busy = this.view.find(m => m.hotkey === hotkey)!.models.some(s => s.active > 0); return {idle: !busy, release() {}}; }
  capacityObservation(hotkey: string) { return {uninterrupted: () => this.interrupt !== hotkey}; }
  async *serveLoadTest(hotkey: string, body: Record<string, unknown>, signal: AbortSignal) {
    const m = this.machine.get(hotkey)!;
    if (this.serialize) while (this.active.get(m)) await Bun.sleep(1);
    const start = performance.now();
    const packed = start - this.previousStart < this.prefillWindowMs;
    this.previousStart = start;
    const now = (this.active.get(m) ?? 0) + 1; this.active.set(m, now);
    const slow = now > this.capacity.get(m)!;
    try {
      const tag = String((body.messages as any)[0].content).length;
      const n = (body.messages as any)[0].content.startsWith('probe') ? 8 : 30;
      for (let i = 0; i < n; i++) {
        if (signal.aborted) throw Error('cancelled');
        await Bun.sleep(slow ? 12 : 1);
        const token = (packed || this.cheap.has(hotkey)) ? `cheap${i}` : `t${tag}_${i}`;
        yield {choices: [{delta: {content: token}, logprobs: {content: [{token, logprob: -0.1, top_logprobs: [{token, logprob: -0.1}, {token: 'alt', logprob: -3}, ...(this.five ? extra() : [])]}]}}]};
      }
      yield {choices: [{delta: {}, finish_reason: 'length'}]};
    } finally { this.active.set(m, this.active.get(m)! - 1); }
  }
}
const honestReferee = async (_model: string, body: Record<string, unknown>) => {
  const tag = String((body.messages as any)[0].content).length;
  return Array.from({length: 12}, (_, i) => ({choices: [{logprobs: {content: [{token: `t${tag}_${i}`, logprob: -0.1,
    top_logprobs: [{token: `t${tag}_${i}`, logprob: -0.1}, {token: 'alt', logprob: -3}]}]}}]}));
};
const hw = (classes: string[]) => async (hotkey: string) => ({key: hardwareKey('2026-12-01T00:00:00Z', [hotkey + '-gpu']), classes});
// Fast streams decode at ~1000 tok/s and slow ones at ~80; a 200 tok/s floor separates them.
const tester = (fleet: Fleet, classes: string[], referee: Referee = honestReferee) =>
  new LoadTester(sql, fleet, referee, hw(classes), {floors: {[QWEN]: 200, [GLM]: 200}, startGapMs: 0, log: () => {}});
const target = (hotkey: string, ceiling: number, advertised = 64, model = QWEN) =>
  ({hotkey, model, advertised, ceiling, hardware: hardwareKey('2026-12-01T00:00:00Z', [hotkey + '-gpu'])});

test('a miner advertising 64 concurrent streams that really handles 4 proves 4, not 64', async () => {
  const fleet = new Fleet();
  fleet.add('larp', {capacity: 4, advertised: 64});
  const [r] = await tester(fleet, ['b300']).runGroup([target('larp', 4)]);
  expect(r).toMatchObject({conclusive: true, proven: 4, units: 1, output_check: 'pass'});
  expect(r.levels.map(l => l.level)).toEqual([1, 2, 4, 6]);
  expect(r.levels.at(-1)).toMatchObject({pass: false, reason: 'decode_below_floor'});
  const stored = await provenAt(sql, Date.now() + 1000);
  expect(stored.get(`larp|${QWEN}`)).toMatchObject({proven: 4, units: 1, ceiling: 4});
});

test('an honest B300 proves its full ceiling; a 5090 is capped at one unit however fast it is', async () => {
  const fleet = new Fleet();
  fleet.add('big', {capacity: 64}); fleet.add('small', {capacity: 64});
  const t = tester(fleet, ['b300']);
  expect((await t.runGroup([target('big', 4)]))[0]).toMatchObject({proven: 16, units: 4});
  expect((await t.runGroup([target('small', 1)]))[0]).toMatchObject({proven: 4, units: 1});
});

test('outputs from a cheaper model fail the referee check: proven 0', async () => {
  const fleet = new Fleet();
  fleet.add('swap', {capacity: 64}); fleet.cheap.add('swap');
  const [r] = await tester(fleet, ['rtx5090']).runGroup([target('swap', 1)]);
  expect(r).toMatchObject({conclusive: true, proven: 0, units: 0, reason: 'output_mismatch', output_check: 'fail'});
});

test('no referee or customer work mid-test is missing evidence: inconclusive, the last proven level stands', async () => {
  const fleet = new Fleet();
  fleet.add('a', {capacity: 8});
  const none = tester(fleet, ['rtx5090'], async () => null);
  expect((await none.runGroup([target('a', 1)]))[0]).toMatchObject({conclusive: false, output_check: 'unavailable'});
  fleet.interrupt = 'a';
  expect((await tester(fleet, ['rtx5090']).runGroup([target('a', 1)]))[0]).toMatchObject({conclusive: false, reason: 'interrupted'});
  expect((await provenAt(sql, Date.now() + 1000)).size).toBe(0);
});

test('only legacy mismatch results are due for an immediate re-test on upgrade', async () => {
  const fleet = new Fleet();
  fleet.add('a', {capacity: 8});
  const [row] = await tester(fleet, ['rtx5090'], async () => []).runGroup([target('a', 1)]);
  await sql`UPDATE subnet_load_tests SET conclusive=true,reason='output_mismatch',levels='[{"level":1}]'::jsonb`;
  const upgraded = tester(fleet, ['rtx5090']);
  await upgraded.refresh();
  expect(upgraded.due('a', QWEN, row.hardware)).toBe(true);
  await sql`UPDATE subnet_load_tests SET levels='[{"level":1,"comparison_version":4}]'::jsonb`;
  const versionFour = tester(fleet, ['rtx5090']);
  await versionFour.refresh();
  expect(versionFour.due('a', QWEN, row.hardware)).toBe(true);
  await sql`UPDATE subnet_load_tests SET levels='[{"level":1,"comparison_version":5}]'::jsonb`;
  await sql`UPDATE subnet_load_tests SET levels='[{"level":1,"comparison_version":6}]'::jsonb`;
  const versionSix = tester(fleet, ['rtx5090']);
  await versionSix.refresh();
  expect(versionSix.due('a', QWEN, row.hardware)).toBe(true);
  await sql`UPDATE subnet_load_tests SET levels='[{"level":1,"comparison_version":7}]'::jsonb`;
  const versionSeven = tester(fleet, ['rtx5090']);
  await versionSeven.refresh();
  expect(versionSeven.due('a', QWEN, row.hardware)).toBe(true);
  await sql`UPDATE subnet_load_tests SET levels='[{"level":1,"comparison_version":8}]'::jsonb`;
  const versionEight = tester(fleet, ['rtx5090']);
  await versionEight.refresh();
  expect(versionEight.due('a', QWEN, row.hardware)).toBe(true);
  await sql`UPDATE subnet_load_tests SET levels='[{"level":1,"comparison_version":9}]'::jsonb`;
  const restarted = tester(fleet, ['rtx5090']);
  await restarted.refresh();
  expect(restarted.due('a', QWEN, row.hardware)).toBe(false);
});

test('a short compatible prefix needs a re-test and does not supersede a proven result', async () => {
  const fleet = new Fleet();
  fleet.add('a', {capacity: 8});
  await tester(fleet, ['rtx5090']).runGroup([target('a', 1)]);
  for (const shortReferee of [true, false]) {
    const referee: Referee = async (model, body) => {
      expect(body.max_tokens).toBe(LOAD.maxTokens);
      expect(body).toMatchObject({temperature: 0, top_p: 1, seed: 0});
      const chunks = await honestReferee(model, body);
      if (shortReferee) return chunks.slice(0, 4);
      // Same top-five distribution, different selected token after three shared tokens.
      chunks[3].choices[0].logprobs.content[0].token = 'alt';
      return chunks;
    };
    const [row] = await tester(fleet, ['rtx5090'], referee).runGroup([target('a', 1)]);
    expect(row).toMatchObject({conclusive: false, output_check: 'unavailable', reason: 'insufficient_comparison'});
    const stored = await provenAt(sql, Date.now() + 1000);
    expect(stored.get('a|' + QWEN)?.proven).toBe(4);
  }
});

test('a compatible short prefix can use one distinct same-level reserve and still needs a full comparison', async () => {
  const fleet = new Fleet();
  fleet.add('a', {capacity: 8});
  for (const outcome of ['full', 'short', 'disputed', 'wrong']) {
    const samples: string[] = [];
    const referee: Referee = async (model, body) => {
      samples.push(JSON.stringify(body.messages));
      if (outcome === 'disputed' && samples.length === 2) return 'unconfirmed_peer_mismatch';
      const chunks = await honestReferee(model, body);
      if (samples.length === 1 || outcome === 'short') chunks[3].choices[0].logprobs.content[0].token = 'alt';
      if (outcome === 'wrong' && samples.length === 2) chunks[0].choices[0].logprobs.content[0].top_logprobs = [{token:'other',logprob:0}];
      return chunks;
    };
    const [r] = await tester(fleet, ['rtx5090'], referee).runGroup([target('a', 1, 2)]);
    expect(new Set(samples).size).toBe(samples.length);
    expect(samples.length).toBe(outcome === 'full' ? 3 : 2);
    expect(r.conclusive).toBe(outcome === 'full' || outcome === 'wrong');
    expect(r.output_check).toBe(outcome === 'full' ? 'pass' : outcome === 'wrong' ? 'fail' : 'unavailable');
  }
});

test('a three-position spread mismatch or one early outside token cannot zero a miner', async () => {
  const fleet = new Fleet();
  fleet.add('a', {capacity: 8});
  for (const fault of ['spread', 'outside', 'long-spread']) {
    let calls = 0;
    const referee: Referee = async (model, body) => {
      const chunks = await honestReferee(model, body);
      if (++calls === 1) {
        for (const chunk of chunks) chunk.choices[0].logprobs.content[0].top_logprobs[1].logprob = -12;
        if (fault !== 'long-spread') {
          const entry = chunks[2].choices[0].logprobs.content[0];
          entry.token = 'alt';
          if (fault === 'outside') entry.top_logprobs = [{token:'alt',logprob:0}];
        }
      }
      return chunks;
    };
    const [r] = await tester(fleet, ['rtx5090'], referee).runGroup([target('a', 1, 2)]);
    expect(r.conclusive).toBe(fault === 'long-spread');
    expect(r.reason).toBe(fault === 'long-spread' ? 'output_mismatch' : 'insufficient_comparison');
  }
});

test('a disputed open-peer verdict records an inconclusive attempt and leaves previous proof intact', async () => {
  const fleet = new Fleet();
  fleet.add('a', {capacity: 8});
  await tester(fleet, ['rtx5090']).runGroup([target('a', 1)]);
  const panel: Referee = async () => 'unconfirmed_peer_mismatch';
  const [row] = await tester(fleet, ['rtx5090'], panel).runGroup([target('a', 1)]);
  expect(row).toMatchObject({conclusive:false, output_check:'unavailable', reason:'unconfirmed_peer_mismatch'});
  expect((await provenAt(sql, Date.now()+1000)).get('a|'+QWEN)?.proven).toBe(4);
});

test('an unchecked or entirely different hardware panel cannot corroborate a negative verdict', () => {
  expect(comparableWitness('rtxpro6000', null, 'rtxpro6000')).toBe(false);
  expect(comparableWitness('rtxpro6000', 'rtx5090', 'rtxpro5000')).toBe(false);
  expect(comparableWitness('rtxpro6000', 'rtx5090', 'rtxpro6000')).toBe(false);
  expect(comparableWitness('rtxpro6000', 'rtxpro6000', 'rtxpro6000')).toBe(true);
  expect(comparableWitness('rtxpro6000,rtxpro6000', 'rtxpro6000', 'rtxpro6000')).toBe(false);
});

test('an open peer alone or a split pair cannot zero a miner; matching independent witnesses can', async () => {
  const body = {messages: [{content: 'synthetic test'}]};
  const good = await honestReferee(QWEN, body);
  const wrong = structuredClone(good);
  for (const chunk of wrong) {
    const entry = chunk.choices[0].logprobs.content[0];
    entry.token = 'wrong';
    entry.top_logprobs = [{token: 'wrong', logprob: -0.1}];
  }
  const {positionsFromChunks} = await import('../src/verify');
  const seen = positionsFromChunks(good);
  expect(await corroboratePeer(wrong, seen, async () => null)).toBe('unconfirmed_peer_mismatch');
  expect(await corroboratePeer(wrong, seen, async () => good)).toBe('unconfirmed_peer_mismatch');
  expect(await corroboratePeer(wrong, seen, async () => wrong.slice(0,3))).toBe('unconfirmed_peer_mismatch');
  expect(await corroboratePeer(wrong, seen, async () => wrong)).toBe(wrong);
  expect(await corroboratePeer(good, seen, async () => { throw Error('unexpected second request'); })).toBe(good);
});

test('two referees agreeing with each other cannot turn a three-position spread difference into a zero', async () => {
  const chunks = await honestReferee(QWEN, {messages:[{content:'same context'}]});
  const {positionsFromChunks} = await import('../src/verify');
  const observed = positionsFromChunks(chunks);
  observed[2].token = 'alt';
  for (const position of observed) position.top[1].logprob = -12;
  expect(await corroboratePeer(chunks, observed, async () => { throw Error('no decisive primary contradiction'); })).toBe(chunks);
});

test('two hotkeys sharing one GPU are tested together and split its capacity instead of each claiming all of it', async () => {
  const fleet = new Fleet();
  fleet.add('twin1', {machine: 'gpu', capacity: 4, ip: '10.0.0.1'}); fleet.add('twin2', {machine: 'gpu', capacity: 4, ip: '10.0.0.1'});
  const t = tester(fleet, ['b300']);
  const alone = await t.runGroup([target('twin1', 4)]);
  expect(alone[0].proven).toBe(4);                               // tested alone, one hotkey shows the GPU's 4
  const together = await t.runGroup([target('twin1', 4), target('twin2', 4)]);
  expect(together.map(r => r.proven)).toEqual([2, 2]);         // together they prove the GPU's real 4, split
  expect(together.every(r => r.group.length === 2)).toBe(true);
});

test('scheduler: groups co-located hotkeys, skips busy miners, and never takes the last free miner of a model', async () => {
  const fleet = new Fleet();
  fleet.add('solo', {capacity: 4});
  const t = tester(fleet, ['rtx5090']);
  await t.tick();
  await Bun.sleep(50);
  expect(fleet.holds).toEqual([]);                               // the only Qwen miner stays with customers
  const overdue = new LoadTester(sql, fleet, honestReferee, hw(['rtx5090']), {floors: {[QWEN]: 200}, startGapMs: 0, log: () => {}, now: () => Date.now() + LOAD.drainAfterMs});
  (overdue as any).dueSince.set('solo', Date.now() - 1);
  expect(overdue.due('solo', QWEN, 'x')).toBe(true);
  fleet.add('x1', {capacity: 4, ip: '10.0.0.9'}); fleet.add('x2', {capacity: 4, ip: '10.0.0.9'}); fleet.add('busy', {capacity: 4, busy: true});
  await t.tick();
  for (let i = 0; i < 100 && (await sql`SELECT count(*)::int n FROM subnet_load_tests`)[0].n < 3; i++) await Bun.sleep(50);
  const rows = await sql`SELECT hotkey,group_hotkeys FROM subnet_load_tests ORDER BY hotkey`;
  expect(rows.map((r: any) => r.hotkey)).not.toContain('busy');
  const x1 = rows.find((r: any) => r.hotkey === 'x1');
  expect(x1 && [...x1.group_hotkeys].sort()).toEqual(['x1', 'x2']);
  expect(LOAD.retestMaxMs).toBeLessThanOrEqual(86_400_000);      // re-tested at least daily
});

test('staggering avoids shared prefill while still requiring overlapping decode', async () => {
  const fleet = new Fleet();
  fleet.add('a', {capacity:4, advertised:4});
  fleet.prefillWindowMs = 3;
  const make = () => new LoadTester(sql, fleet, honestReferee, hw(['rtx5090']), {startGapMs: 8, log: () => {}});
  const [staggered] = await make().runGroup([target('a',1,4)]);
  expect(staggered).toMatchObject({proven:4, conclusive:true, output_check:'pass'});
  expect(staggered!.levels.at(-1)!.start_offsets_ms![3]).toBeGreaterThanOrEqual(20);
  fleet.serialize = true;
  const [serialized] = await make().runGroup([target('a',1,4)]);
  expect(serialized).toMatchObject({proven:1,conclusive:false});
  expect((await provenAt(sql,Date.now()+1000)).get('a|'+QWEN)?.proven).toBe(4);
  expect(serialized!.levels.at(-1)?.reason).toBe('decode_did_not_overlap');
});

test('an operator retest bypasses cooldown once without bypassing normal scheduling afterward', async () => {
  const fleet = new Fleet();
  fleet.add('a',{capacity:4,advertised:4});
  const t = target('a',1,4);
  await tester(fleet,['rtx5090']).runGroup([t]);
  const after = Date.now()+1;
  await Bun.sleep(5);
  const options = {startGapMs:0, retest:{hotkey:'a',model:QWEN,after},log:()=>{}};
  const queued = new LoadTester(sql,fleet,honestReferee,hw(['rtx5090']),options);
  await queued.refresh();
  expect(queued.due('a',QWEN,t.hardware)).toBe(true);
  expect((await queued.runGroup([t]))[0]).toMatchObject({conclusive:true});
  expect(queued.due('a',QWEN,t.hardware)).toBe(false);
  const restarted = new LoadTester(sql,fleet,honestReferee,hw(['rtx5090']),options);
  await restarted.refresh();
  expect(restarted.due('a',QWEN,t.hardware)).toBe(false);
});

test('load-test distance ignores batching noise confined to the tail and preserves material changes', () => {
  const positions = Array.from({length:12},(_,i)=>({token:'t'+i,top:[
    {token:'t'+i,logprob:-.05},{token:'a',logprob:-3},{token:'b',logprob:-12},
    {token:'c',logprob:-13},{token:'d',logprob:-14}]}));
  const frames = positions.map(p=>({choices:[{logprobs:{content:[{token:p.token,logprob:-.05,top_logprobs:p.top}]}}]}));
  const tail = positions.map(p=>({...p,top:p.top.map((t,i)=>({...t,logprob:t.logprob-(i>=2?2:0)}))}));
  expect(supportsNegativeVerdict(frames,tail)).toBe(false);
  const changed = tail.map(p=>({...p,top:p.top.map((t,i)=>({...t,logprob:t.logprob-(i===0?1.25:0)}))}));
  expect(supportsNegativeVerdict(frames,changed)).toBe(true);
  expect(supportsNegativeVerdict(frames,tail.map(p=>({...p,token:'outside'})))).toBe(true);
});

test('matched replay keeps sample index and rejects serialized witness streams',async()=>{
  const fleet = new Fleet();
  fleet.add('witness',{capacity:4});
  const batch={bodies:[{messages:[{content:'short'}]},{messages:[{content:'chosen sample'}]}],offsets:[0,8],index:1};
  const observed=await replayLoadBatch(fleet,'witness',batch);
  expect(observed?.length).toBe(12);
  expect((observed?.[0] as any).choices[0].delta.content).toBe('t13_0');
  fleet.serialize=true;
  expect(await replayLoadBatch(fleet,'witness',batch)).toBeNull();
});

test('a shared assistant prefix resumes comparison without excusing out-of-distribution tokens',async()=>{
  const observed=Array.from({length:12},(_,i)=>({
    token:i===0?'[':String(i),
    top:i===0?[{token:'[',logprob:-.75},{token:'{',logprob:-.75}]:[{token:String(i),logprob:-.1}],
  }));
  const chunk = (p:typeof observed[number])=>({choices:[{logprobs:{content:[{token:p.token,top_logprobs:p.top}]}}]});
  const referee=observed.map((p,i)=>chunk(i===0?{...p,token:'{'}:p));
  const body={model:QWEN,messages:[{role:'user',content:'Synthetic ledger'}]};
  const batch={bodies:[body,body],offsets:[0,500],index:1};
  const ids = (s:string)=>s==='[' ? [1] : [];
  const replay=async (resumed:ReplayBatch)=>{
    expect(resumed.bodies[0]).toBe(body);
    expect(resumed.bodies[1]).toMatchObject({continue_final_message:true,add_generation_prompt:false,
      messages:[body.messages[0],{role:'assistant',content:'['}]});
    return observed.slice(1).map(chunk);
  };
  expect(await alignLoadReplay(referee,observed,batch,ids,replay)).toMatchObject({resumedAfter:1,positions:{length:12}});
  expect(await alignLoadReplay(referee,observed,batch,()=>[1,2],replay)).toBeNull();
  expect(await alignLoadReplay(referee,observed,batch,ids,async()=>null)).toBeNull();
  expect(await alignLoadReplay(referee,[{...observed[0],token:'!'},...observed.slice(1)],batch,ids,replay)).toBeNull();
});

test('seven miners at four streams stay within a single 400ms launch window', () => {
  expect(launchGap(28,500)*27).toBeLessThanOrEqual(400);
  expect(launchGap(28,0)).toBe(0);
  expect(launchGap(4,8)).toBe(8);
});

test('missing overlap at four permits only independently checked trials and never capacity',async()=>{
  for (const available of [true,false]) {
    const fleet=new Fleet();
    fleet.add('a',{capacity:4});
    let calls=0;
    const serve=fleet.serveLoadTest.bind(fleet);
    fleet.serveLoadTest=(...args)=>{
      fleet.serialize=++calls>3;
      return serve(...args);
    };
    const [r]=await tester(fleet,['rtx5090'],available?honestReferee:async()=>null).runGroup([target('a',1,4)]);
    expect(r).toMatchObject({conclusive:false,proven:2,output_check:available?'pass':'unavailable'});
    expect(r.reason==='verified_lower_level').toBe(available);
    expect((await provenAt(sql,Date.now()+1000)).size).toBe(0);
  }
});

test('only the first output mismatch after a same-hardware pass gets a 30 minute retry, even after restart', async () => {
  const fleet = new Fleet();
  fleet.add('retry',{capacity:4,advertised:4});
  const t = target('retry',1,4);
  let now = Date.now();
  const make = () => new LoadTester(sql,fleet,honestReferee,hw(['rtx5090']),{startGapMs:0,now:()=>now,log:()=>{}});
  const live = make();
  expect((await live.runGroup([t]))[0].proven).toBe(4);
  now += 1000;
  fleet.cheap.add('retry');
  expect((await live.runGroup([t]))[0].reason).toBe('output_mismatch');
  expect(live.result('retry',QWEN)?.proven).toBe(0);
  now += 30*60_000-1;
  expect(live.due('retry',QWEN,t.hardware)).toBe(false);
  const restarted = make();
  await restarted.refresh();
  expect(restarted.due('retry',QWEN,t.hardware)).toBe(false);
  now++;
  expect(live.due('retry',QWEN,t.hardware)).toBe(true);
  expect(restarted.due('retry',QWEN,t.hardware)).toBe(true);
  await sql`UPDATE subnet_load_tests SET hardware='old' WHERE proven>0`;
  await restarted.refresh();
  expect(restarted.due('retry',QWEN,t.hardware)).toBe(false);
  await sql`UPDATE subnet_load_tests SET hardware=${t.hardware} WHERE proven>0`;
  expect((await live.runGroup([t]))[0].reason).toBe('output_mismatch');
  now += 30*60_000;
  await restarted.refresh();
  expect(restarted.due('retry',QWEN,t.hardware)).toBe(false);
});

const extra = () => ['b','c','d'].map(token=>({token, logprob:-4.5}));
test('Qwen4 exact-text drift defers once only with a clean second input, never grants proof',async()=>{
  for (const mode of ['isolated','both','extreme','malformed']) {
    const fleet = new Fleet(), key = 'drift-'+mode;
    fleet.five = true;
    fleet.add(key,{capacity:8});
    let calls=0;
    const referee: Referee = async (model,body)=>{
      const chunks=await honestReferee(model,body);
      const change = ++calls%2===1 || mode==='both';
      for(const chunk of chunks) {
        const top=chunk.choices[0].logprobs.content[0].top_logprobs;
        top.push(...extra());
        if(change) for(const t of top.slice(1)) t.logprob -= mode==='extreme'?4:0.9;
        if(mode==='malformed') top.pop();
      }
      return chunks;
    };
    const run=async()=> (await tester(fleet,['rtx5090'],referee).runGroup([target(key,1,2)]))[0];
    if(mode==='isolated') expect(await run()).toMatchObject({conclusive:false,output_check:'unavailable',reason:'matched_text_drift'});
    expect(await run()).toMatchObject({conclusive:true,proven:0,reason:'output_mismatch'});
  }
});

test('launch fingerprint checks actual load streams only on the bound solo host during launch',async()=>{
  const {launchBinding} = await import('../src/load-test');
  const {DS1214} = await import('../src/deepseek1214');
  const {positionsFromChunks} = await import('../src/verify');
  const probes = await Promise.all(Array.from({length:14},async(_,i)=>{
    const messages=[{role:'user',content:'probe'.repeat(i+1)}];
    const positions=positionsFromChunks(await honestReferee(DS1214,{messages})).slice(0,8);
    for(const p of positions) p.top.push(...extra());
    return {id:String(i),messages,positions};
  }));
  const fingerprint={model:DS1214,max_tokens:8,thresholds:{top1:.9,overlap:.8,distance:.35},probes};
  for(const mode of ['valid','wrong','changed','expired','peer','interrupted','no-top5']){
    const fleet=new Fleet(), key='launch-'+mode;
    fleet.five=mode!=='no-top5';
    fleet.add(key,{model:DS1214,capacity:4});
    if(mode==='peer') fleet.add('other',{model:DS1214,capacity:4});
    if(mode==='wrong') fleet.cheap.add(key);
    if(mode==='interrupted') fleet.interrupt=key;
    const t=target(key,8,4,DS1214);
    const launchPin={binding:launchBinding(key,mode==='changed'?'other':t.hardware,fingerprint),
      fingerprint,start:Date.now()-(mode==='expired'?8:1)*86400000};
    const tester=new LoadTester(sql,fleet,async()=>null,hw(Array(4).fill('rtxpro6000')),{startGapMs:0,launchPin,log:()=>{}});
    const [r]=await tester.runGroup([t]);
    if(mode==='valid') expect(r).toMatchObject({proven:4,units:4,conclusive:true,output_check:'pass'});
    else expect(r.conclusive && r.output_check==='pass').toBe(false);
  }
});

test('cross-class replay requires two independent owners, identities and addresses', () => {
  const a={hotkey:'a',owner:'x',ip:'1'}, b={hotkey:'b',owner:'y',ip:'2'};
  const id=(s:string)=>s==='alias'?'x':s;
  for (const patch of [{owner:'x'},{owner:'alias'},{ip:'1'},{ip:'unknown'},{owner:''},{hotkey:'a'}])
    expect(independentPair([a,{...b,...patch}],id)).toBeUndefined();
  expect(independentPair([a,{...b,owner:'alias'},b],id)).toEqual([a,b]);
});

test('cross-class batch fallback needs both passes and mutual agreement, never supplies a negative', async () => {
  const positions = (delta=0) => Array.from({length:12},(_,i)=>({token:String(i),
    top:Array.from({length:5},(_,j)=>({token:String(i+j),logprob:-.5-j*.5+delta}))}));
  const chunks = (ps:ReturnType<typeof positions>)=>ps.map(p=>({choices:[{logprobs:{content:[{token:p.token,top_logprobs:p.top}]}}]}));
  const good=chunks(positions()), unknown='unconfirmed_peer_mismatch';
  expect(await crossClassReplay(positions(),async()=>good)).toEqual(good);
  for(const bad of [null,good.slice(0,7),chunks(positions(-1)),chunks(positions().map(p=>({...p,token:'wrong'})))]) {
    for(const k of [0,1]) expect(await crossClassReplay(positions(),async i=>i===k?bad:good)).toBe(unknown);
  }
  expect(await crossClassReplay(positions(),async i=>chunks(positions(i===0?.35:-.35)))).toBe(unknown);
  expect(await crossClassReplay(positions().map(p=>({...p,top:p.top.slice(0,1)})),async()=>good)).toBe(unknown);
});
