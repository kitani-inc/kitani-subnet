import { expect, test } from 'bun:test';
import { transitionCapacity, type RewardWindowRow } from '../src/reward-transition';
import { RewardCapacity, type CapacityWindow } from '../src/reward-capacity';
import { GPU_WORK_MAX_PRODUCTS, GPU_WORK_MS, type GpuWorkResult } from '../src/gpu-work';

const day = 86_400_000;
const from = 100;
const earning = from + 7;
const healthy = { uptime: 1, gated: false };
function round(epoch: number, quarter: number, rates: Record<string, number>, eligible = Object.keys(rates).length): RewardWindowRow {
  const verified = Object.keys(rates).length;
  const usable = verified >= 2 && verified * 3 >= eligible * 2;
  return { slot: (epoch - 1) * 4 + quarter, eligible, attempted: eligible, verified,
    usable, rates: usable ? rates : { format: 'joint-partial-v1', rates } };
}
function blend(epoch: number, readiness: Record<string, number>, windows: RewardWindowRow[],
  stats = Object.fromEntries(Object.keys(readiness).map(key => [key, healthy])),
  owners = new Map(Object.keys(stats).map(key => [key, key + '-owner']))) {
  const result = transitionCapacity({ epoch, from, epochMs: day, readiness: new Map(Object.entries(readiness)), owners, stats, windows, owner: 'owner' });
  expect([...result.scores.values()].every(n => Number.isSafeInteger(n) && n > 0)).toBe(true);
  expect([...result.scores.values()].reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(result.scale);
  return result;
}

test('starts with readiness, preserves the reserve, then ramps over seven days for measured peers', () => {
  const ready = { a: .2, b: .3 };
  for (const days of [0, 1, 3, 7, 8]) {
    const epoch = from + days;
    const w = [0, 1].map(i => round(epoch, i, { a: 3, b: 1 }));
    const result = blend(epoch, ready, w);
    const fraction = Math.min(1, days / 7);
    expect(result.measuredMiners).toBe(2);
    expect(result.measuredFraction).toBeCloseTo(fraction, 12);
    expect(result.scores.get('a')! / result.scale).toBeCloseTo((1 - fraction) * .2 + fraction * .75, 8);
    expect(result.scores.get('b')! / result.scale).toBeCloseTo((1 - fraction) * .3 + fraction * .25, 8);
  }
});

test('partial synchronized rounds count only after activation; a sparse sample cannot claim the full pool', () => {
  const ready = { a: .25, b: .25, busy: .25, old: .25 };
  const previous = [0, 1].map(i => round(from, i, { a: 3, b: 1 }, 4));
  expect(blend(from, ready, previous).measuredMiners).toBe(0);
  const w = [0, 1].map(i => round(earning, i, { a: 3, b: 1 }, 4));
  expect(blend(earning, ready, w.map(row => ({ ...row, rates: { a: 3, b: 1 } })))).toMatchObject({ measuredMiners: 0, measuredWindows: 0 });
  const result = blend(earning, ready, w);
  expect(result.measuredWindows).toBe(2);
  expect(result.measuredMiners).toBe(2);
  expect(result.measuredFraction).toBe(.5);
  expect(Object.fromEntries(result.scores)).toEqual({ a: 500_000_000, b: 250_000_000, busy: 125_000_000, old: 125_000_000 });
  expect(blend(earning, ready, []).scores.get('busy')).toBe(250_000_000);
});

test('two independent calendar slots required; duplicates, mismatched coverage, stale and malformed windows ignored', () => {
  const w = round(earning, 0, { a: 5, b: 1 });
  const ready = { a: .5, b: .25 };
  for (const second of [
    w, { ...w, slot: String(w.slot) }, { ...w, slot: Number(w.slot) - 1 }, { ...w, slot: Number(w.slot) + 4 },
    { ...w, slot: Number(w.slot) + 1, usable: false }, { ...w, slot: Number(w.slot) + 1, verified: 3 },
    { ...w, slot: Number(w.slot) + 1, rates: { a: 3, b: Infinity } }, round(earning, 1, { a: 4 }, 4), round(earning, 1, { a: GPU_WORK_MAX_PRODUCTS / 3 + 0.01, b: 1 }),
  ]) {
    const result = blend(earning, ready, [w, second]);
    expect(result.measuredMiners).toBe(0);
    expect(result.measuredFraction).toBe(0);
    expect(result.scores.get('a')).toBe(500_000_000);
  }
});

test('simultaneous splits and alternating aliases cannot multiply measured work when aggregate throughput is unchanged', () => {
  const single = blend(earning, { a: .5, b: .5 }, [0, 1, 2, 3].map(i => round(earning, i, { a: 10, b: 10 })));
  for (const timeshare of [true, false]) {
    const w = [0, 1, 2, 3].map(i => {
      const rates: Record<string, number> = { b: 10 };
      if (timeshare) rates[i < 2 ? 'a1' : 'a2'] = 10;
      else { rates.a1 = 3; rates.a2 = 7; }
      return round(earning, i, rates, 3);
    });
    const split = blend(earning, { a1: .25, a2: .25, b: .5 }, w);
    expect(split.measuredFraction).toBe(1);
    expect(split.scores.get('a1')! + split.scores.get('a2')!).toBe(single.scores.get('a')!);
    expect(split.scores.get('b')).toBe(single.scores.get('b'));
  }
});

test('one owner splitting ten ways cannot increase its measured budget, even during partial coverage', () => {
  for (const peerParticipates of [false, true]) {
    const score = (n: number) => {
      const aliases = Array.from({ length: n }, (_, i) => 'alias' + i);
      const readiness = Object.fromEntries(aliases.map(key => [key, .25 / n]));
      const owners = new Map(aliases.map(key => [key, 'one-coldkey']));
      for (const key of ['peer', 'busy', 'offline-proof']) { owners.set(key, key); readiness[key] = .25; }
      const rates = Object.fromEntries(aliases.map(key => [key, 10 / n]));
      if (peerParticipates) rates.peer = 10;
      const w = [0, 1].map(i => round(earning, i, rates, owners.size));
      const result = blend(earning, readiness, w, undefined, owners);
      return { ...result, share: aliases.reduce((sum, key) => sum + (result.scores.get(key) ?? 0), 0) };
    };
    const single = score(1), split = score(10);
    expect(single.measuredFraction).toBe(peerParticipates ? .5 : 0);
    expect(split.measuredGroups).toBe(single.measuredGroups);
    expect(split.measuredFraction).toBe(single.measuredFraction);
    expect(Math.abs(split.share - single.share)).toBeLessThanOrEqual(10);
    expect(split.scores.get('busy')).toBe(single.scores.get('busy'));
  }
});

test('earning-epoch uptime and one-off, unbound, or gated observations leave their own share unearned', () => {
  const w = [round(earning, 0, { a: 2, b: 1, gated: 3, unbound: 2, x: 1 }), round(earning, 1, { a: 2, b: 1, gated: 3, unbound: 2, y: 1 })];
  const stats = { a: { uptime: .5, gated: false }, b: healthy, unbound: healthy, gated: { uptime: 1, gated: true }, owner: healthy };
  const owners = new Map([['a', 'first'], ['b', 'second'], ['gated', 'third']]);
  const result = blend(earning, { a: .25, gated: .25, owner: .25 }, w, stats, owners);
  expect(result.measuredFraction).toBe(1);
  expect(result.measuredGroups).toBe(2);
  expect([...result.scores.keys()]).toEqual(['a', 'b']);
  expect(result.scores.get('a')! / result.scale).toBeCloseTo((4 / 18) * .5, 8);
});

test('only an integrity-valid partial round is marked for settlement', () => {
  for (const issue of ['skew', 'local', 'ceiling', 'clean']) {
    const saved: CapacityWindow[] = [];
    let now = 100_000;
    const sampler = new RewardCapacity(w => saved.push(w), () => now);
    const peers = ['a', 'b', 'c', 'idle-skip', 'old', 'busy'].map((hotkey, i) => ({
      hotkey, idle: i < 3, supportsWork: true,
      socket: { send() { if (issue === 'skew') now += 200; }, close() {} },
    }));
    sampler.start(peers);
    for (const p of peers.slice(0, 3)) {
      const result: GpuWorkResult = { status: 'verified', batch: 48, nonce: 'fixture', elapsedMs: GPU_WORK_MS,
        products: p.hotkey === 'c' && issue === 'ceiling' ? GPU_WORK_MAX_PRODUCTS : 2,
        localFailure: p.hotkey === 'c' && issue === 'local' };
      sampler['complete'](p.socket, result);
      sampler['verifier'].cancel(p.socket);
    }
    expect(saved).toHaveLength(1);
    if (issue === 'clean' || issue === 'ceiling') {
      expect(saved[0]).toMatchObject({ usable: false, partialVerified: true,
        rates: { a: 2 / 3, b: 2 / 3, c: issue === 'ceiling' ? GPU_WORK_MAX_PRODUCTS / 3 : 2 / 3 } });
      expect(saved[0].cappedHotkeys).toEqual(issue === 'ceiling' ? ['c'] : undefined);
    } else {
      expect(saved[0]).toMatchObject({ usable: false, rates: {} });
      expect(saved[0].partialVerified).toBeUndefined();
    }
  }
});
