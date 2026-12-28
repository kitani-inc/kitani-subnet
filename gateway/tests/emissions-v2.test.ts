import { afterAll, beforeAll, expect, test } from 'bun:test';
import {
  V2, MODEL_SPECS, groupKey, allocateV2, splitRollover, beats, beatingNow, cleanStreak, concurrencyStats, epochAt, epochsFor, planRosterV2, publicRosterV2,
  advanceChallenges, readyChallenges, requiredPositions, rosterScoresV2, sizeTargets, targetUnits, updateChallenges, validateV2,
  type Demand, type TierTarget, type V2Candidate,
} from '../src/emissions-v2';
import { DS_SPEC } from '../src/deepseek1214';
import { rosterPreference } from '../src/paid-roster';
import { readinessShares } from '../src/reward-readiness';
import { References, referenceRetake } from '../src/references';
import { initializeTestDatabase, testDatabase } from './db';
import { Epochs } from '../src/scoring';

const ms = 4_320_000, epoch = 460_000;
const QWEN = 'qwen/qwen4-35b-a3b', GLM = 'z-ai/glm-5.3-flash-uncensored';
let n = 0;
function cand(patch: Partial<V2Candidate> = {}): V2Candidate {
  const i = n++;
  return {hotkey: `hk-${i}`, owner: `owner-${i}`, model: QWEN, gpus: [`gpu-${i}`], zdr: false, observedSlots: 4, provenSlots: 4, ceilingUnits: 1, requests: 500, success: 1, p95Seconds: 20,
    uptime7d: .99, sshPassRate: 1, gpuWorkRate: .9, ttftP95Ms: 1500, ttftMedianMs: 800, latencyBasis: 'us', ...patch};
}
/** One target group, everything else empty, so a test controls exactly one model and tier. */
function only(model: string, tier: 'zdr' | 'open', primary: number, reserve: number): TierTarget[] {
  return sizeTargets([], undefined, epoch, ms).map(t => t.model === model && t.tier === tier ? {...t, primary, reserve} : {...t, primary: 0, reserve: 0});
}
const stats = (keys: string[], uptime = 1) => Object.fromEntries(keys.map(k => [k, {uptime, gated: false}]));

test('activation epoch: Fri Dec 11 2026 12:00 PM EST falls in gateway epoch 415974 (360 blocks x 12 s)', () => {
  expect(epochAt('2026-12-11T12:00:00-05:00', 360)).toBe(415974);
  expect(new Date(415974 * ms).toISOString()).toBe('2026-12-11T16:48:00.000Z');
  // Assignments for the first term are published 24 hours before it: Thu Dec 10 by 11:48 AM EST.
  expect(new Date(415974 * ms - 86_400_000).toISOString()).toBe('2026-12-10T16:48:00.000Z');
  expect(epochsFor(V2.vestMs, ms)).toBe(60);
});

test('time-weighted p99 and peak concurrency', () => {
  // Two requests overlap for 10% of the window, one runs alone for 20%.
  const s = concurrencyStats([[0, 300], [200, 300]], 0, 1000);
  expect(s).toEqual({p99: 2, peak: 2});
  expect(concurrencyStats([[0, 5], [995, 1000]], 0, 1000)).toEqual({p99: 0, peak: 1});
  expect(concurrencyStats([[0, 500], [500, 1000]], 0, 1000).peak).toBe(1); // back-to-back is not concurrent
});

test('tiers: each tier is sized from its own demand; ZDR positions need Sumsub, open positions need no KYC', () => {
  const demand: Demand[] = [{model: QWEN, tier: 'open', p99: 24, peak: 30}, {model: QWEN, tier: 'zdr', p99: 3, peak: 6}];
  const t = sizeTargets(demand, undefined, epoch, ms);
  expect(t.find(x => x.model === QWEN && x.tier === 'open')).toMatchObject({primary: 8, reserve: 2}); // 1.25 x 24 / 4, 1.25 x 30 / 4
  expect(t.find(x => x.model === QWEN && x.tier === 'zdr')).toMatchObject({primary: 1, reserve: 1});
  expect(t.find(x => x.model === GLM && x.tier === 'open')).toMatchObject({primary: 1, reserve: 1, gpuUnits: 4});
  // GLM positions are 4 units, Qwen positions 1.
  expect(targetUnits(t)).toBe(t.reduce((a, x) => a + (x.primary + x.reserve) * (x.model === GLM ? 4 : 1), 0));
  const verified = cand({zdr: true, uptime7d: .9}), open = [cand(), cand(), cand()];
  const plan = planRosterV2(epoch, only(QWEN, 'zdr', 1, 1), [...open, verified]);
  expect(plan.members.map(m => m.hotkey)).toEqual([verified.hotkey]); // open-only miners never take a ZDR position
  const both = planRosterV2(epoch, [...only(QWEN, 'zdr', 1, 0)].map((x, i, a) => x), [...open, verified]);
  expect(both.members[0]).toMatchObject({hotkey: verified.hotkey, tier: 'zdr'});
  const openPlan = planRosterV2(epoch, only(QWEN, 'open', 2, 1), open);
  expect(openPlan.members).toHaveLength(3);
  expect(openPlan.members.every(m => m.tier === 'open')).toBe(true);
  // A ZDR-verified miner can still take an open position when ZDR is full.
  const mixed = sizeTargets([], undefined, epoch, ms).map(t => t.model === QWEN ? {...t, primary: 1, reserve: 0} : {...t, primary: 0, reserve: 0});
  const two = cand({zdr: true}), p = planRosterV2(epoch, mixed, [verified, two]);
  expect(p.members.map(m => m.tier).sort()).toEqual(['open', 'zdr']);
  const opted = {...verified, openOnly:true, uptime7d:1};
  const prior = planRosterV2(epoch,mixed,[verified]);
  const next = planRosterV2(epoch+20,mixed,[opted],{previous:prior});
  expect(next.members.map(m=>m.tier)).toEqual(['open']);
  expect(prior.members.map(m=>m.tier)).toEqual(['zdr']);
  const challenger = {...two,uptime7d:1};
  expect(beatingNow(prior,[verified,challenger]).size).toBe(1);
  expect(beatingNow(prior,[verified,{...challenger,openOnly:true}]).size).toBe(0);
  expect(planRosterV2(epoch,mixed,[opted,{...two,gpus:opted.gpus}]).members).toHaveLength(1);
});

test('selection: pass/fail latency bar, then 7-day uptime, SSH history, verified GPU work; no per-operator cap', () => {
  const slow = cand({ttftP95Ms: V2.ttftBarMs + 1, uptime7d: 1});
  const unmeasured = cand({ttftP95Ms: null, latencyBasis: 'none', uptime7d: 1});
  const best = cand({uptime7d: .999}), sshBetter = cand({uptime7d: .99, sshPassRate: 1, gpuWorkRate: 0});
  const workBetter = cand({uptime7d: .99, sshPassRate: .9, gpuWorkRate: 1}), last = cand({uptime7d: .99, sshPassRate: .9, gpuWorkRate: .5});
  const plan = planRosterV2(epoch, only(QWEN, 'open', 3, 1), [last, workBetter, slow, unmeasured, sshBetter, best]);
  expect(plan.members.map(m => m.hotkey)).toEqual([best.hotkey, sshBetter.hotkey, workBetter.hotkey, last.hotkey]);
  expect(plan.members.map(m => m.role)).toEqual(['primary', 'primary', 'primary', 'reserve']);
  // One operator with the best GPUs can hold every position; ties lean toward a second operator.
  const a = [0, 1, 2].map(() => cand({owner: 'same', person: 'p1', uptime7d: 1}));
  expect(planRosterV2(epoch, only(QWEN, 'open', 3, 0), [...a, cand({uptime7d: .5})]).members.every(m => m.owner === 'same')).toBe(true);
  const tie = [cand({owner: 'same', person: 'p1'}), cand({owner: 'same', person: 'p1'}), cand({owner: 'other', person: 'p2'})];
  expect(planRosterV2(epoch, only(QWEN, 'open', 2, 0), tie).members.map(m => m.person).sort()).toEqual(['p1', 'p2']);
  // Diversity is per person: two coldkeys of one Sumsub identity are one operator.
  const alias = [cand({owner: 'ck1', person: 'sumsub:x'}), cand({owner: 'ck2', person: 'sumsub:x'}), cand({owner: 'ck3', person: 'sumsub:y'})];
  expect(planRosterV2(epoch, only(QWEN, 'open', 2, 0), alias).members.map(m => m.person).sort()).toEqual(['sumsub:x', 'sumsub:y']);
  // Units follow load-tested concurrency, not GPU count: one B300 that proved a full GLM position (8 streams) earns 4 units,
  // a box that proved 4 GLM streams earns 2.
  const glm = planRosterV2(epoch, only(GLM, 'open', 2, 0), [cand({model: GLM, gpus: ['g1'], provenSlots: 8, ceilingUnits: 4}), cand({model: GLM, gpus: ['g5', 'g6', 'g7', 'g8'], provenSlots: 4, ceilingUnits: 4})]);
  expect(glm.members.map(m => m.units)).toEqual([4, 2]);
  expect(validateV2(glm)).toBe(glm);
  expect(publicRosterV2(glm).members.every(m => !('gpus' in m) && !('owner' in m) && !('person' in m))).toBe(true);
});

test('incumbency: a challenger replaces the weakest incumbent only after beating it continuously for 24 hours', () => {
  const inc = [cand({uptime7d: .99}), cand({uptime7d: .95})];
  const t = only(QWEN, 'open', 2, 0);
  const first = planRosterV2(epoch, t, inc);
  const challenger = cand({uptime7d: .999});
  // No race: a better newcomer does not displace an incumbent by itself.
  const next = planRosterV2(epoch + 20, t, [...inc, challenger], {previous: first});
  expect(next.members.map(m => m.hotkey).sort()).toEqual(inc.map(c => c.hotkey).sort());
  expect(next.members.every(m => m.incumbent)).toBe(true);
  const key = `${QWEN}|open|${challenger.hotkey}`;
  expect(beatingNow(first, [...inc, challenger])).toEqual(new Set([key]));
  const t0 = 1_000_000;
  let clock = updateChallenges(new Map(), new Set([key]), t0);
  clock = updateChallenges(clock, new Set([key]), t0 + 23 * 3_600_000);
  expect(readyChallenges(clock, t0 + 23 * 3_600_000).size).toBe(0);
  // A lapse restarts the clock.
  const lapsed = updateChallenges(updateChallenges(clock, new Set(), t0 + 23.5 * 3_600_000), new Set([key]), t0 + 24 * 3_600_000);
  expect(readyChallenges(lapsed, t0 + 25 * 3_600_000).size).toBe(0);
  const ready = readyChallenges(clock, t0 + 24 * 3_600_000);
  expect(ready).toEqual(new Set([key]));
  const swapped = planRosterV2(epoch + 20, t, [...inc, challenger], {previous: first, ready});
  expect(swapped.members.map(m => m.hotkey)).toEqual([challenger.hotkey, inc[0].hotkey]); // the weakest (.95) left
  // Equal on the ranking criteria is not beating, whatever the tiebreaks say.
  expect(beats(cand({uptime7d: .95, serviceMs: 1}), inc[1])).toBe(false);
  // A departed or failing incumbent leaves a vacancy that the best candidate fills at once.
  const failing = {...inc[1], requests: 10};
  expect(planRosterV2(epoch + 20, t, [inc[0], failing, challenger], {previous: first}).members.map(m => m.hotkey).sort())
    .toEqual([inc[0].hotkey, challenger.hotkey].sort());
});

test('automatic growth at 80% of roster capacity; shrinking needs 7 days of public notice', () => {
  const notice = epochsFor(V2.shrinkNoticeMs, ms);
  const base = sizeTargets([{model: QWEN, tier: 'open', p99: 8, peak: 12}], undefined, epoch, ms);
  const q = (t: TierTarget[]) => t.find(x => x.model === QWEN && x.tier === 'open')!;
  expect(q(base)).toMatchObject({primary: 3, reserve: 1}); // capacity 16 slots
  // Peak 12.8 = 80% of 16: no growth. Peak 13 > 80%: grows at the next term.
  expect(q(sizeTargets([{model: QWEN, tier: 'open', p99: 8, peak: 12.8}], base, epoch + 20, ms))).toMatchObject({primary: 3, reserve: 1});
  const grown = sizeTargets([{model: QWEN, tier: 'open', p99: 8, peak: 13}], base, epoch + 20, ms);
  expect(q(grown).primary + q(grown).reserve).toBe(5);
  expect(requiredPositions(4, 8, 13)).toEqual({primary: 3, reserve: 2});
  // Demand falls: the size holds and a shrink is announced in the published plan.
  const low: Demand[] = [{model: QWEN, tier: 'open', p99: 1, peak: 2}];
  const announced = sizeTargets(low, grown, epoch + 40, ms);
  expect(q(announced)).toMatchObject({primary: 3, reserve: 2, shrink: {primary: 1, reserve: 1, noticedEpoch: epoch + 40, effectiveEpoch: epoch + 40 + notice}});
  const held = sizeTargets(low, announced, epoch + 40 + notice - 1, ms);
  expect(q(held)).toMatchObject({primary: 3, reserve: 2});
  expect(q(held).shrink!.effectiveEpoch).toBe(epoch + 40 + notice);
  const applied = sizeTargets(low, held, epoch + 40 + notice, ms);
  expect(q(applied)).toMatchObject({primary: 1, reserve: 1});
  expect(q(applied).shrink).toBeUndefined();
  // Recovery during the notice cancels the shrink.
  expect(q(sizeTargets([{model: QWEN, tier: 'open', p99: 9, peak: 15}], announced, epoch + 60, ms)).shrink).toBeUndefined();
});

test('two positions with distinct GPUs under one person earn separate capped awards', () => {
  const pair = [cand({person:'shared'}), cand({person:'shared'})];
  const plan = planRosterV2(epoch, only(QWEN, 'open', 1, 1), pair);
  const {scores, scale} = rosterScoresV2(plan, stats(pair.map(c => c.hotkey)), new Map(pair.map(c => [c.hotkey, c.owner])));
  const result = allocateV2({epoch: 416197, pool:100_000_000n, owner:'burn', scale, scores, inputs:[], vestEpochs:60, streak:()=>60});
  expect(result.accounts.filter(a => a.leftover).map(a => a.leftover)).toEqual([2_500_000n, 2_500_000n]);
  expect(result.burned).toBe(20_000_000n);
});

test('rollover is capped independently per paid position and excess cascades to uncapped peers', () => {
  const scores = new Map([['one', 900], ['two', 100], ['large', 50]]);
  for (let i = 0; i < 10; i++) {
    scores.set('peer' + i, 1);
  }
  const awards = splitRollover(1000n, scores);
  expect(awards.get('one')).toBe(100n);
  expect(awards.get('two')).toBe(100n);
  expect(awards.get('large')).toBe(100n); // originally below 10%, above once the first cap binds
  for (let i = 0; i < 10; i++) expect(awards.get('peer' + i)).toBe(70n);
  expect([...awards.values()].reduce((sum, n) => sum + n, 0n)).toBe(1000n);
  expect(splitRollover(1000n, new Map([...scores].reverse()))).toEqual(awards);
  expect(() => splitRollover(1000n, new Map([['bad',-1]]))).toThrow();
});

test('rollover never exceeds the original cap or pays a zero score, even with rounding and few positions', () => {
  for (const amount of [0n, 9n, 10n, 103n, 100000001n]) {
    for (let count = 1; count <= 24; count++) {
      const scores = new Map<string, number>();
      for (let i = 0; i < count * 2; i++) {
        scores.set('h' + i, i * i);
      }
      const awards = splitRollover(amount, scores);
      expect(awards.has('h0')).toBe(false);
      for (const award of awards.values()) expect(award <= amount / 10n).toBe(true);
      const max = BigInt(scores.size - 1) * (amount / 10n);
      expect([...awards.values()].reduce((a, b) => a + b, 0n)).toBe(max < amount ? max : amount);
    }
  }
});

test('uptime vesting: credit vests after 72 outage-free hours; an outage loses only that hotkey\'s pending credit', () => {
  const vest = 60, pool = 100_000_000n, scale = 10e6; // 10 target units, two filled
  const scores = new Map([['a', 1e6], ['b', 1e6]]);
  const base = {epoch: 416197, pool, owner: 'burn', scale, scores, inputs: [], vestEpochs: vest};
  // a is vested, b is new (streak 10): b's credit is pending, a gets its credit plus its capped share.
  const r1 = allocateV2({...base, streak: h => h === 'a' ? vest : 10});
  const credit = 75_000_000n / 10n;
  const a1 = r1.accounts.find(x => x.hotkey === 'a')!, b1 = r1.accounts.find(x => x.hotkey === 'b')!;
  expect(a1.vested).toBe(credit);
  expect(b1).toMatchObject({vested: 0n, pending: credit, leftover: 0n});
  expect(r1.burned).toBe(83_250_000n);
  expect(a1.base).toBe(16_750_000n); // 7.5 earned plus 9.25 of rollover
  // b reaches 72 hours: pending is released on top of this epoch's credit.
  const r2 = allocateV2({...base, pending: new Map([['b', credit * 5n]]), streak: () => vest});
  const b2 = r2.accounts.find(x => x.hotkey === 'b')!;
  expect(b2).toMatchObject({vested: credit, released: credit * 5n, pending: 0n});
  expect(r2.burned).toBe(38_000_000n);
  // Released pending is bounded by the capacity budget; the rest stays pending, never lost.
  const r3 = allocateV2({...base, pending: new Map([['b', 200_000_000n]]), streak: () => vest});
  const b3 = r3.accounts.find(x => x.hotkey === 'b')!;
  expect(b3.released + credit * 2n).toBe(75_000_000n);
  expect(b3.pending).toBe(200_000_000n - b3.released);
  // An outage forfeits b's pending only; a (vested) still receives capped rollover.
  const r4 = allocateV2({...base, pending: new Map([['b', 5_000_000n], ['c', 7n]]), streak: h => h === 'b' ? 0 : vest});
  expect(r4.accounts.find(x => x.hotkey === 'b')).toMatchObject({forfeited: 5_000_000n, pending: credit, vested: 0n});
  expect(r4.accounts.find(x => x.hotkey === 'a')!.vested).toBe(credit);
  expect(r4.accounts.find(x => x.hotkey === 'c')!.released).toBe(7n);
  // Streaks come from signed stats: newest first, a missing epoch is not an outage, a low-uptime epoch is.
  const ok = {x: {uptime: 1, gated: false}}, down = {x: {uptime: .5, gated: false}};
  expect(cleanStreak('x', ok, [ok, null, ok, down, ok])).toBe(4);
  expect(cleanStreak('x', down, [ok])).toBe(0);
  expect(cleanStreak('x', ok, [{}])).toBe(1); // offline (absent) in the previous epoch
});

test('capped rollover preserves funded usage, penalties and refund recovery', () => {
  const pool = 100_000_000n, scale = 4e6, vest = 60;
  const scores = new Map([['a', 1e6], ['b', 3e6 / 2]]); // b at half uptime on a 3-unit share is fine for the split
  const samples = new Map([['b', {current: 1, outdated: 1, unknown: 0}]]);
  const r = allocateV2({epoch: 416197, pool, owner: 'burn', scale, scores, vestEpochs: vest, streak: () => vest, samples,
    inputs: [{hotkey: 'traffic', cash: 10_000_000n, debit: 0n}, {hotkey: 'a', cash: 0n, debit: 2_000_000n}]});
  const by = (h: string) => r.accounts.find(x => x.hotkey === h)!;
  expect(by('traffic').usage).toBe(7_000_000n);    // 70% of funded cash; a non-roster miner earns traffic only
  expect(by('traffic').leftover).toBe(0n);
  expect(by('b').leftover).toBe(0n);               // outdated version: no leftover share, and a 25% cut on credit
  expect(r.withheld).toBe(28_125_000n * 25n / 100n);
  expect(by('a').recovered).toBe(2_000_000n);
  // One current position gets at most 10% of the residual.
  expect(r.burned).toBe(r.withheld + 2_000_000n + r.unallocatedRollover);
  expect(r.leftover).toBeGreaterThan(0n);
  const paid = r.accounts.reduce((t, x) => t + x.base + x.usage - x.recovered, 0n);
  expect(paid + r.burned).toBe(pool);
  // Traffic over budget is scaled down, never up.
  const heavy = allocateV2({epoch: 416197, pool, owner: 'burn', scale, scores: new Map(), vestEpochs: vest, streak: () => vest,
    inputs: [{hotkey: 'x', cash: 100_000_000n, debit: 0n}, {hotkey: 'y', cash: 100_000_000n, debit: 0n}]});
  expect(heavy.accounts.map(x => x.usage)).toEqual([12_500_000n, 12_500_000n]);
  expect(heavy.burned).toBe(75_000_000n); // nobody on the roster: nothing can receive leftover
  expect(() => allocateV2({epoch: 416197, pool, owner: 'burn', scale: 1, scores, vestEpochs: vest, streak: () => vest, inputs: []})).toThrow();
});

test('ZDR-tier credit needs identity evidence on every sample; the cut goes to the roster, not burn', () => {
  const r = allocateV2({epoch: 416197, pool: 100_000_000n, owner: 'burn', scale: 2e6, scores: new Map([['z', 1e6], ['o', 1e6]]), inputs: [], vestEpochs: 60, streak: () => 60,
    identity: new Map([['z', {eligible: 1, total: 2}]])});
  expect(r.accounts.find(x => x.hotkey === 'z')!.vested).toBe(18_750_000n);
  expect(r.accounts.find(x => x.hotkey === 'o')!.vested).toBe(37_500_000n); // open tier: no identity needed
  expect(r.identityCut).toBe(18_750_000n);
  expect(r.burned).toBe(35_000_000n);
});

test('capacity scores follow the frozen roster, uptime and owner binding', () => {
  const p = planRosterV2(epoch, only(QWEN, 'open', 2, 0), [cand({owner: 'o1'}), cand({owner: 'o2', observedSlots: 2})]);
  const [m1, m2] = p.members;
  const owners = new Map(p.members.map(m => [m.hotkey, m.owner]));
  const {scores, scale} = rosterScoresV2(p, {...stats([m1.hotkey], .5), [m2.hotkey]: {uptime: 1, gated: true}}, owners);
  expect(scores).toEqual(new Map([[m1.hotkey, 500_000]]));
  expect(scale).toBe(2e6);
  expect(rosterScoresV2(p, stats([m1.hotkey]), new Map()).scores.size).toBe(0);
  expect(() => validateV2({...p, members: [{...m1, units: 9}]})).toThrow();
  expect(() => validateV2({...p, totalUnits: 99})).toThrow();
});

test('routing: ZDR requests use ZDR positions; open requests use open, then idle ZDR positions', () => {
  const targets = sizeTargets([], undefined, epoch, ms).map(t => t.model === QWEN ? {...t, primary: 1, reserve: 0} : {...t, primary: 0, reserve: 0});
  const z = cand({zdr: true, uptime7d: 1}), o = cand();
  const p = planRosterV2(epoch, targets, [z, o]);
  const owner = (h: string) => p.members.find(m => m.hotkey === h)?.owner;
  const free: [string, number][] = [[z.hotkey, 8], [o.hotkey, 8], ['overflow', 8]];
  expect(rosterPreference(free, p, QWEN, () => 0, owner, new Set([z.hotkey,o.hotkey]))).toEqual([[z.hotkey, 4]]);
  expect(rosterPreference(free, p, QWEN, () => 0, owner)).toEqual([[o.hotkey, 4]]);
  expect(rosterPreference(free, p, QWEN, h => h === o.hotkey ? 4 : 0, owner)).toEqual([[z.hotkey, 4]]);
  expect(rosterPreference(free, p, QWEN, () => 4, owner)).toEqual([['overflow', 8]]);
});

for (const {model} of [...MODEL_SPECS, DS_SPEC]) {
  test(`ZDR overflow shares the Open slot budget and requires approval: ${model}`, () => {
    const seat = (hotkey:string, tier:'zdr'|'open', role:'primary'|'reserve') =>
      ({hotkey, owner:'operator', model, slots:4, tier, role});
    const plan = {members:[
      seat('primary','zdr','primary'), seat('reserve','zdr','reserve'),
      seat('open','open','primary'), seat('spare','open','reserve'),
      {...seat('elsewhere','open','primary'),model:'different-model'},
    ]};
    const free: [string,number][] = plan.members.map(m=>[m.hotkey, 32]);
    free.push(['unseated', 5]);
    const owner = () => 'operator';
    const approved = new Set(['reserve','open','spare','elsewhere','unseated']);
    const before = JSON.stringify(plan);
    // Missing primary consent, then a busy reserve. The other model is never borrowed.
    expect(rosterPreference(free,plan,model,()=>0,owner,approved)).toEqual([['reserve',4]]);
    const busy = (h:string) => h==='open' ? 3 : 4;
    expect(rosterPreference(free,plan,model,busy,owner,approved)).toEqual([['open',1],['unseated',5]]);
    expect(rosterPreference(free,plan,model,()=>4,owner,approved)).toEqual([['unseated',5]]);
    expect(rosterPreference(free,plan,model,busy,owner,new Set(['spare','elsewhere']))).toEqual([]);
    expect(rosterPreference(free,plan,model,()=>0,owner,new Set())).toEqual([]);
    expect(rosterPreference(free,undefined,model,()=>0,owner,new Set())).toEqual([]);
    expect(rosterPreference([['spare',1]],plan,model,()=>0,owner,approved)).toEqual([['spare',1]]);
    expect(JSON.stringify(plan)).toBe(before);
  });
}

test('readiness counts one unit per person (Sumsub identity), not per coldkey', () => {
  const ck = (c: string) => '5' + c.repeat(47);
  const checks = ['h1', 'h2', 'h3'].map((h, i) => ({hotkey: h, kind: 'liveness', ok: true, detail: `miner_version=0.2.5;readiness_v1=${ck(['a', 'b', 'c'][i])},1000`}));
  const st = stats(['h1', 'h2', 'h3']);
  const byColdkey = readinessShares(checks, st, 'burn');
  expect(byColdkey.groups).toBe(3);
  const persons = new Map([[ck('a'), 'sumsub:alice'], [ck('b'), 'sumsub:alice']]);
  const byPerson = readinessShares(checks, st, 'burn', persons);
  expect(byPerson.groups).toBe(2);
  expect(byPerson.shares.get('h1')! + byPerson.shares.get('h2')!).toBeCloseTo(byPerson.shares.get('h3')!);
});

const sql = testDatabase();
beforeAll(async () => {
  await initializeTestDatabase(sql);
  await sql.unsafe(await Bun.file(new URL('../schema/102-subnet-references.sql', import.meta.url)).text());
});
afterAll(() => sql.close());

test('reference re-take: MTP-on PRO 6000 rows are ignored and a fresh MTP-off host seeds a new name', async () => {
  const env = {KITANI_REFERENCE_RETAKE: `${QWEN}:rtxpro6000,qwen/qwen4-35b-a3b-uncensored:rtxpro6000`, KITANI_REFERENCE_RETAKE_AFTER: '2026-12-09T12:00:00Z'};
  const retake = referenceRetake(env)!;
  expect(retake.pairs).toHaveLength(2);
  expect(() => referenceRetake({...env, KITANI_REFERENCE_RETAKE_AFTER: 'soon'})).toThrow();
  expect(() => referenceRetake({...env, KITANI_REFERENCE_RETAKE: `${QWEN}:rtxpro6000ref2`})).toThrow();
  const probe = {id: 'p', messages: [{role: 'user', content: 'x'}], positions: [{token: 'a', top: [{token: 'a', logprob: -.1}]}]};
  const fp = (hardware?: string) => ({model: QWEN, max_tokens: 1, thresholds: {top1: .9, overlap: .9, distance: .2}, probes: [probe], ...(hardware ? {hardware} : {})}) as any;
  await sql`DELETE FROM subnet_references`;
  await sql`INSERT INTO subnet_references(model,hardware,hotkey,fingerprint,created_at) VALUES
    (${QWEN},'rtxpro6000','old',${JSON.stringify(fp('rtxpro6000'))}::jsonb,'2026-12-03T00:00:00Z'),
    (${QWEN},'rtx5090','other',${JSON.stringify(fp('rtx5090'))}::jsonb,'2026-12-03T00:00:00Z')`;
  const refs = new References(sql, retake);
  const loaded = new Map([[QWEN, fp('primary')]]);
  await refs.load(loaded);
  expect(loaded.get(QWEN)!.variants!.map((v: any) => v.hardware)).toEqual(['rtx5090']);
  // The retired row keeps its name; the re-take is stored under the next free name of the same GPU type.
  expect(await refs.add(QWEN, 'rtxpro6000', 'new', fp('rtxpro6000'))).toBe('rtxpro6000ref2');
  const again = new Map([[QWEN, fp('primary')]]);
  await new References(sql, retake).load(again);
  expect(again.get(QWEN)!.variants!.map((v: any) => v.hardware).sort()).toEqual(['rtx5090', 'rtxpro6000ref2']);
  // Pinned hotkeys: only Kitani's own reference host may seed a re-taken type. Other types are unaffected.
  const pinned = new References(sql, referenceRetake({...env, KITANI_REFERENCE_RETAKE_HOTKEYS: 'kitani-ref'}));
  expect(await pinned.add('qwen/qwen4-35b-a3b-uncensored', 'rtxpro6000', 'stranger', fp())).toBe(false);
  expect(await pinned.add('qwen/qwen4-35b-a3b-uncensored', 'rtxpro6000', 'kitani-ref', fp())).toBe('rtxpro6000');
  expect(await new References(sql).add(QWEN, 'rtx5090', 'x', fp())).toBe(false);
});

test('model specs match the v1 planning units', () => {
  expect(MODEL_SPECS.map(s => s.gpuUnits)).toEqual([1, 1, 1, 1, 4]);
});

test('served jobs record the ZDR flag, customer country and normalized TTFT once migration 108 is installed', async () => {
  const e = new Epochs(sql, '42'.repeat(32), 132, 360, 'burn');
  await e.recordServed('ev-old', 'hk', QWEN, {zdr: true, region: 'US', ttftMs: 812.4});
  e.servedDetail = true;
  await e.recordServed('ev-1', 'hk', QWEN, {zdr: true, region: 'US', ttftMs: 812.4});
  await e.recordServed('ev-2', 'hk', QWEN, {zdr: false, region: 'usa', ttftMs: -1});
  const rows = [...await sql`SELECT job_id,zdr,region,normalized_ttft_ms t FROM subnet_served WHERE job_id LIKE 'ev-%' ORDER BY job_id`];
  expect(rows).toEqual([{job_id: 'ev-1', zdr: true, region: 'US', t: 812}, {job_id: 'ev-2', zdr: false, region: null, t: null},
    {job_id: 'ev-old', zdr: null, region: null, t: null}]);
});

test('a sole ZDR miner credits proven units across a vacant reserve while a second miner gets its own share', () => {
  const target = only(QWEN,'zdr',1,1);
  const primary = cand({zdr:true,provenSlots:8,ceilingUnits:2,uptime7d:1});
  const solo = planRosterV2(epoch,target,[primary]);
  expect(solo.members).toMatchObject([{hotkey:primary.hotkey,role:'primary',units:2}]);
  expect(validateV2(solo)).toBe(solo);
  const paired = planRosterV2(epoch+20,target,[primary,cand({zdr:true,uptime7d:.9})],{previous:solo});
  expect(paired.members.map(m=>[m.role,m.units])).toEqual([['primary',1],['reserve',1]]);
  expect(validateV2(paired)).toBe(paired);
});

test('low-demand ZDR retention uses existing proven capacity and preserves observed safety and performance gates', () => {
  const target = only(QWEN,'zdr',1,1);
  const incumbent = cand({zdr:true});
  const previous = planRosterV2(epoch,target,[incumbent]);
  const quiet = {...incumbent,requests:0,success:0,p95Seconds:0,ttftP95Ms:null};
  const plan = (c: V2Candidate, targets=target) => planRosterV2(epoch+20,targets,[c],{previous});
  expect(plan(quiet).members).toHaveLength(1);
  expect(plan({...quiet,hotkey:'new-key'}).members).toHaveLength(0);
  expect(plan({...quiet,gpus:['changed']}).members).toHaveLength(0);
  expect(plan({...quiet,provenSlots:0}).members).toHaveLength(0);
  expect(plan({...quiet,unhealthy:true}).members).toHaveLength(0);
  expect(plan({...quiet,requests:10,success:.9,p95Seconds:10}).members).toHaveLength(0);
  expect(plan({...quiet,ttftP95Ms:V2.ttftBarMs+1}).members).toHaveLength(0);
  expect(plan(quiet,target.map(t=>({...t,p99:1}))).members).toHaveLength(0);
  expect(plan(quiet,only(QWEN,'open',1,1)).members).toHaveLength(0);
});

for (const tier of ['open', 'zdr'] as const) test(`a healthy ${tier} reserve can renew on sparse paid samples and can be beaten`, () => {
  const zdr = tier === 'zdr';
  const targets = only(QWEN,tier,1,1).map(t => ({...t,p99:1}));
  const primary = cand({zdr,uptime7d:1});
  const reserve = cand({zdr,uptime7d:.97});
  const previous = planRosterV2(epoch,targets,[primary,reserve]);
  expect(previous.members[1]?.role).toBe('reserve');
  const quiet = {...reserve, requests:0, success:0, p95Seconds:0, ttftP95Ms:null, freshLoadPass:true};
  const renew = (patch:Partial<V2Candidate>) => planRosterV2(epoch+20,targets,[primary,{...quiet,...patch}],{previous}).members.length;
  expect(renew({})).toBe(2);
  expect(renew({requests:3,success:1,p95Seconds:10})).toBe(2);
  for (const patch of [{freshLoadPass:false},{uptime7d:.94},{attempts:1},{provenSlots:2},{unhealthy:true},
    {gpus:['other']},{owner:'other'},{hotkey:'other'},...(zdr ? [{zdr:false}] : []),{ttftP95Ms:V2.ttftBarMs+1},
    {requests:100,success:1,p95Seconds:10},{requests:3,success:.66,p95Seconds:10}]) expect(renew(patch)).toBe(1);
  const challenger = cand({zdr});
  const ready = new Set([groupKey(QWEN,tier)+'|'+challenger.hotkey]);
  expect(planRosterV2(epoch+20,targets,[primary,quiet,challenger],{previous,ready}).members.map(m=>m.hotkey))
    .toEqual([primary.hotkey,challenger.hotkey]);
});

test('challenge inheritance: reserve the displaced units before survivors expand and keep them on renewal', () => {
  // Replay the 11-unit Open group. Two 1.5-unit holders can now prove two.
  const targets = only(QWEN, 'open', 4, 7);
  const miners = [6,8,8,8,6,8].map((provenSlots,i) => cand({provenSlots, ceilingUnits:2, uptime7d:1-i/100}));
  const previous = planRosterV2(epoch,targets,miners);
  const holders = miners.map(c => ({...c,provenSlots:8}));
  const winner = cand({uptime7d:.995,provenSlots:8,ceilingUnits:2});
  const pool = [...holders,winner];
  const ready = new Set([groupKey(QWEN,'open')+'|'+winner.hotkey]);
  const next = planRosterV2(epoch+20,targets,pool,{previous,ready});
  const renewal = planRosterV2(epoch+40,targets,pool,{previous:next});
  for (const plan of [next, renewal]) {
    expect(validateV2(plan).members.map(m => m.units)).toEqual([1.5,2,2,2,2,1.5]);
    expect(plan.members[1]).toMatchObject({hotkey:winner.hotkey,role:'primary',slots:8});
    expect(plan.filledUnits).toBe(11);
  }
  expect(next.members[1].incumbent).toBe(false);
  expect(previous.members.map(m=>m.units)).toEqual([1.5,2,2,2,1.5,2]);
  const limited = planRosterV2(epoch+20,targets,[...holders,{...winner,provenSlots:6}],{previous,ready});
  expect(validateV2(limited).members.map(m=>m.units)).toEqual([2,1.5,2,2,2,1.5]);
});

test('challenge inheritance: simultaneous ZDR replacements take their own awards within the group budget', () => {
  const targets = only(QWEN,'zdr',2,3);
  const miner = (uptime7d:number,units:number) => cand({zdr:true,uptime7d,ceilingUnits:3,provenSlots:units*4});
  const retained=miner(1,1), second=miner(.97,1.5), weakest=miner(.96,2.5);
  const previous=planRosterV2(epoch,targets,[retained,second,weakest]);
  const a=miner(.99,3), b=miner(.98,3);
  const ready = new Set([a,b].map(c=>groupKey(QWEN,'zdr')+'|'+c.hotkey));
  const pool = [b,weakest,{...retained,provenSlots:12},second,a];
  const next=planRosterV2(epoch+20,targets,pool,{previous,ready});
  expect(validateV2(next).members.map(m=>[m.hotkey,m.units])).toEqual([[retained.hotkey,1],[a.hotkey,2.5],[b.hotkey,1.5]]);
  const smaller=planRosterV2(epoch+20,only(QWEN,'zdr',2,2),pool,{previous,ready});
  expect(validateV2(smaller).members.map(m=>m.units)).toEqual([1,2.5,.5]);
});

test('GLM: a large vacancy filler gets only the gap, including on renewal', () => {
  const targets = only(GLM, 'open', 3, 2);
  const miner = (hotkey:string, uptime7d:number, units:number) => cand({hotkey, uptime7d, model:GLM, provenSlots:units*2, ceilingUnits:units});
  const incumbents = [miner('86', 1, 8), miner('119', .97, 8)];
  const previous = planRosterV2(epoch, targets, incumbents);
  for (const size of [4,16]) {
    const pool = [...incumbents, miner('254', .99, size)];
    const next = planRosterV2(epoch+20, targets, pool, {previous});
    const renewal = planRosterV2(epoch+40, targets, pool, {previous:next});
    for (const plan of [next,renewal]) {
      expect(validateV2(plan).members.map(m => [m.hotkey,m.units])).toEqual([['86',8],['254',4],['119',8]]);
    }
  }
});

test('recurring vacancies pause eligible challengers without free time, stale clocks, or promotion while paused', () => {
  const hour = 3_600_000;
  const inc = [cand({uptime7d: .99}), cand({uptime7d: .95})];
  const challenger = cand({uptime7d: .98});
  const roster = planRosterV2(epoch, only(QWEN, 'open', 2, 0), inc);
  const key = groupKey(QWEN, 'open') + '|' + challenger.hotkey;
  let state = {clocks:new Map<string,number>(),pauses:new Map<string,number>(),ready:new Set<string>()};
  const tick = (time:number, vacancy:boolean, c=challenger) => {
    const gaps = new Set<string>();
    const beating = beatingNow(roster, [...(vacancy ? inc.slice(0,1) : inc), c], undefined, gaps);
    state = advanceChallenges(state.clocks,state.pauses,beating,gaps,time * hour);
    return state;
  };
  expect(tick(0,true).clocks.size).toBe(0);
  expect(tick(1,false).clocks.get(key)).toBe(hour);
  expect(tick(15,true).pauses.get(key)).toBe(15*hour);
  expect(tick(16,false).clocks.get(key)).toBe(2*hour);
  expect(tick(25,true).ready.size).toBe(0);
  expect(tick(26.5,true).ready.size).toBe(0);
  expect(tick(27,false).ready.size).toBe(0);
  expect(tick(28,false).ready.has(key)).toBe(true);
  expect(tick(29,true).ready.size).toBe(0);
  expect(tick(32,false).clocks.get(key)).toBe(32*hour);
  expect(tick(33,true,{...challenger,requests:1}).clocks.size).toBe(0);
  tick(34,false);
  tick(35,true);
  expect(tick(36,false,{...challenger,uptime7d:.92}).clocks.size).toBe(0);
  tick(37,false);
  tick(38,true);
  expect(tick(41,true).clocks.size).toBe(0);
});

test('Open incumbency preserves a same-model ZDR challenge without granting a second position',()=>{
  const t=only(QWEN,'zdr',1,0).map(x=>x.model===QWEN && x.tier==='open'?{...x,primary:1}:x);
  const holder=cand({zdr:true,uptime7d:.95});
  const applicant=cand({zdr:true,uptime7d:.99});
  const first=planRosterV2(epoch,t,[holder]);
  const key=groupKey(QWEN,'zdr')+'|'+applicant.hotkey;
  const start=1_000_000;
  const clocks=updateChallenges(new Map(),beatingNow(first,[holder,applicant]),start);
  const next=planRosterV2(epoch+20,t,[holder,applicant],{previous:first});
  expect(next.members.find(m=>m.hotkey===applicant.hotkey)?.tier).toBe('open');
  const continuing=beatingNow(next,[holder,applicant]);
  expect(continuing).toEqual(new Set([key]));
  const end=start+24*3600000;
  const after=updateChallenges(clocks,continuing,end-180000);
  expect(readyChallenges(after,end-1).size).toBe(0);
  const upgraded=planRosterV2(epoch+40,t,[holder,applicant],{previous:next,ready:readyChallenges(after,end)});
  expect(upgraded.members.filter(m=>m.hotkey===applicant.hotkey).map(m=>m.tier)).toEqual(['zdr']);
  expect(new Set(upgraded.members.map(m=>m.hotkey)).size).toBe(upgraded.members.length);
  for(const patch of [{zdr:false},{uptime7d:.9},{unhealthy:true},{requests:0}])
    expect(beatingNow(next,[holder,{...applicant,...patch}]).has(key)).toBe(false);
});

test('416198 burns half of unused budget before caps, preserving capacity, usage and past weights', () => {
  const scores = new Map(Array.from({length: 10}, (_, i) => [String(i), 1]));
  const run = (epoch: number, pool = 100000n) => allocateV2({epoch, pool, owner:'burn', scale:10,
    scores, inputs:[], vestEpochs:60, streak:()=>60});
  const old = run(416197), next = run(416198);
  expect(old).toMatchObject({leftover:25000n, policyBurn:0n, burned:0n});
  expect(next).toMatchObject({leftover:12500n, policyBurn:12500n, burned:12500n, unallocatedRollover:0n});
  expect(next.weights.find(x=>x.hotkey==='burn')?.weight).toBe(0.125);
  expect(next.accounts.every(x=>x.vested===7500n && x.leftover===1250n)).toBe(true);
  for (const pool of [1n, 99999n, 100001n, 100003n]) {
    const r = run(416199, pool);
    expect(r.policyBurn).toBe((pool-r.vested)/2n);
    expect(r.burned).toBe(r.policyBurn+r.unallocatedRollover);
    expect(r.accounts.reduce((s,x)=>s+x.base+x.usage,r.burned)).toBe(pool);
  }
});

for (const tier of ['open','zdr'] as const) test(`${tier} reserve promotion waives sparse evidence for one renewal only`, () => {
  const zdr = tier === 'zdr';
  const targets = only(QWEN,tier,1,1).map(t => ({...t,p99:1}));
  const a = cand({zdr,uptime7d:.98}), b = cand({zdr,uptime7d:.97});
  const prior = planRosterV2(epoch,targets,[a,b]);
  const promoted = {...b,uptime7d:1,requests:4,ttftP95Ms:null,freshLoadPass:true};
  const previous = planRosterV2(epoch+20,targets,[a,promoted],{previous:prior});
  expect(prior.members[1]).toMatchObject({hotkey:b.hotkey,role:'reserve'});
  expect(previous.members[0]).toMatchObject({hotkey:b.hotkey,role:'primary'});
  const renewal = planRosterV2(epoch+40,targets,[a,promoted],{previous,prior});
  expect(renewal.members[0]).toMatchObject({hotkey:b.hotkey,role:'primary'});
  expect(planRosterV2(epoch+60,targets,[a,promoted],{previous:renewal,prior:previous}).members).toHaveLength(1);
  expect(planRosterV2(epoch+40,targets,[a,promoted],{previous}).members).toHaveLength(1);
  for (const change of [{owner:'other'},{person:'other'},{gpus:['other']},{model:GLM},{tier:zdr?'open' as const:'zdr' as const}]) {
    const changed = {...prior,members:[{...prior.members[1],...change}]};
    expect(planRosterV2(epoch+40,targets,[a,promoted],{previous,prior:changed}).members).toHaveLength(1);
  }
  for (const patch of [{freshLoadPass:false},{uptime7d:.94},{trialOnly:true},{success:.9},{unhealthy:true},
    {gpus:['other']},{provenSlots:1},{p95Seconds:181},{ttftP95Ms:6001},{requests:100}]) {
    expect(planRosterV2(epoch+40,targets,[a,{...promoted,...patch}],{previous,prior}).members).toHaveLength(1);
  }
  const vacancy = new Set<string>();
  const challenger = cand({zdr, uptime7d:1});
  const key = groupKey(QWEN,tier)+'|'+challenger.hotkey;
  const contenders = [a,promoted,challenger];
  beatingNow(previous,contenders,undefined,vacancy);
  expect(vacancy.has(key)).toBe(true);
  vacancy.clear();
  expect(beatingNow(previous,contenders,undefined,vacancy,prior).has(key)).toBe(true);
  expect(vacancy.has(key)).toBe(false);
});

import { incoming, lockedSeats } from '../src/seat-protection';

test('seat protection fills a gap from policy burn only, without diluting payments',()=>{
  const params={epoch,pool:100_000_000n,owner:'burn',scale:2,scores:new Map([['paid',1]]),
    inputs:[{hotkey:'tiny',cash:1000n,debit:0n},{hotkey:'large',cash:20000n,debit:0n},
      {hotkey:'debt',cash:0n,debit:1n}],streak:(h:string)=>h==='new'?1:60,vestEpochs:60};
  const base=allocateV2(params);
  const r=allocateV2({...params,protection:['zero','zero','tiny','large','paid','burn','debt','new']});
  expect(r.protectedKeys).toEqual(['zero','tiny']);
  expect(r.protectedAmount).toBe(9300n);
  expect(r.policyBurn).toBe(base.policyBurn-9300n);
  expect(r.burned).toBe(base.burned-9300n);
  expect(r.vacancyBurn).toBe(base.vacancyBurn);
  for(const h of ['paid','large']) expect(r.weights.find(w=>w.hotkey===h)).toEqual(base.weights.find(w=>w.hotkey===h));
  for(const h of ['zero','tiny']) expect(r.weights.filter(w=>w.hotkey===h)).toEqual([{hotkey:h,weight:0.00005}]);
  expect(r.weights.reduce((s,w)=>s+w.weight,0)).toBeCloseTo(1,12);
  expect(allocateV2({...params,epoch:416197,protection:['zero']}).protectedAmount).toBe(0n);
  const many=allocateV2({...params,protection:Array.from({length:25},(_,i)=>String(i))});
  expect(many.protectedAmount).toBe(50000n);
  expect(many.weights.filter(w=>w.weight===.00002)).toHaveLength(25);
});

test('incoming seat cooldown follows operator, verified identity and GPU across hotkeys',()=>{
  const t=only(QWEN,'open',2,0), active=planRosterV2(epoch,t,[cand()]);
  const next=planRosterV2(epoch+20,t,[cand(),cand()]);
  const [a,b]=next.members;
  const pick=(prior:typeof a[],ok=true)=>incoming(active,next,prior.map(seat=>({term:epoch,seat})),()=>ok);
  expect(pick([])).toHaveLength(2);
  expect(pick([],false)).toEqual([]);
  for(const diff of [{owner:a.owner},{person:a.person},{hotkey:a.hotkey},{gpus:a.gpus}])
    expect(pick([{...active.members[0],...diff}])).toEqual([b.hotkey]);
  b.owner=a.owner;
  expect(pick([])).toEqual([a.hotkey]);
  expect(incoming(active,next,[{term:next.epoch,seat:b}],m=>m!==b)).toEqual([]);
  expect(incoming(next,next,[],()=>true)).toEqual([]);
});

test('signed seat protection works only after lock, ends at activation and survives restart',async()=>{
  const h='5'+'T'.repeat(47), t=only(QWEN,'open',2,0);
  const active=planRosterV2(epoch,t,[cand()]), next=planRosterV2(epoch+20,t,[cand({hotkey:h})]);
  const start=epoch*ms;
  await sql.begin(async tx=>{
    const check=(now=start+ms)=>lockedSeats(tx,active,epoch,ms,epoch,()=>true,now);
    expect(await check()).toBeUndefined();
    await tx`INSERT INTO subnet_paid_rosters VALUES (${epoch+20},${new Date(start-1)},${JSON.stringify(next)}::text::jsonb)`;
    expect((await check())?.keys).toEqual([]);
    await tx`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,inference_port,signed_at,signature,registered_at)
      VALUES (${h},'test',22,'test',8000,now(),'test',${new Date(start-100)})`;
    expect((await check())?.keys).toEqual([h]);
    expect(await check(start+20*ms)).toBeUndefined();
    const old={...next,epoch:epoch-20};
    await tx`INSERT INTO subnet_paid_rosters VALUES (${old.epoch},${new Date(start-40*ms)},${JSON.stringify(old)}::text::jsonb)`;
    await tx`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES (${epoch-25},
      ${JSON.stringify({rewards:{seat_protection:{term:old.epoch,hotkeys:[h]}}})},'test')`;
    expect((await check())?.keys).toEqual([]);
    await tx`UPDATE subnet_epochs SET payload=${JSON.stringify({rewards:{vacancy_fill:{term:old.epoch,hotkeys:[h]}}})}
      WHERE epoch=${epoch-25}`;
    expect((await check())?.keys).toEqual([]);
    await tx`UPDATE subnet_epochs SET epoch=${epoch-140} WHERE epoch=${epoch-25}`;
    expect((await check())?.keys).toEqual([h]);
    await tx`UPDATE subnet_hardware_hosts SET registered_at=${new Date(start+1)} WHERE hotkey=${h}`;
    expect((await check())?.keys).toEqual([]);
  });
});

test('temporary capacity only spends residual vacancy burn, even under releases and refund recovery',()=>{
  const model=GLM,t=only(model,'open',3,3);
  const [m]=planRosterV2(epoch,t,[cand({model,hotkey:'returning',observedSlots:16,provenSlots:16,ceilingUnits:8})]).members;
  expect(m.units).toBe(8);
  const params={epoch,pool:100_000_000n,owner:'burn',scale:32e6,vacancyScale:16e6,scores:new Map([['regular',16e6]]),
    inputs:[{hotkey:m.hotkey,cash:500n,debit:0n}],protection:[m.hotkey,'other'],streak:()=>60,vestEpochs:60};
  for(const release of [0n,30_000_000n,50_000_000n]) {
    const a={...params,pending:new Map([['vesting',release]])};
    const base=allocateV2(a);
    const r=allocateV2({...a,vacancies:[m,m]});
    for(const h of ['regular','other','vesting']) {
      expect(r.weights.find(x=>x.hotkey===h)).toEqual(base.weights.find(x=>x.hotkey===h));
      expect(r.accounts.find(x=>x.hotkey===h)).toEqual(base.accounts.find(x=>x.hotkey===h));
    }
    expect(r.released).toBe(base.released);
    expect(r.usage).toBe(base.usage);
    expect(r.leftover).toBe(base.leftover);
    expect(r.filledAmount).toBe(base.vacancyBurn/2n);
    expect(r.vacancyBurn+r.filledAmount).toBe(base.vacancyBurn);
    expect(r.burned).toBe(base.burned-r.filledAmount+base.protectedAmount-r.protectedAmount);
    expect(r.protectedKeys.includes(m.hotkey)).toBe(!r.filledAmount);
    expect(r.vacancyAwards).toHaveLength(r.filledAmount?1:0);
    expect(r.weights.filter(x=>x.hotkey===m.hotkey)).toHaveLength(1);
    expect(r.weights.reduce((s,w)=>s+w.weight,0)).toBeCloseTo(1,12);
  }
  for(const hotkey of ['regular','burn','debtor','unvested']) {
    const r=allocateV2({...params,vacancies:[{...m,hotkey}],streak:h=>h==='unvested'?59:60,
      inputs:[{hotkey:'debtor',cash:500n,debit:1n}]});
    expect(r.filledAmount).toBe(0n);
  }
  expect(allocateV2({...params,vacancies:[m],vacancyScale:0}).filledAmount).toBe(0n);
});
