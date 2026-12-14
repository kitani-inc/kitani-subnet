import { expect, test } from 'bun:test';
import { QualificationScheduler, type TrialCandidate } from '../src/qualification';

function miner(hotkey: string, operator = hotkey, onlineSeconds = 3600, completed = 0): TrialCandidate {
  return { hotkey, operator, onlineSeconds, completed, operatorOnlineSeconds: onlineSeconds, operatorCompleted: completed };
}

function picks(s: QualificationScheduler, n: number, options: {
  model?: string; zdr?: boolean; vacant?: boolean; candidates?: TrialCandidate[]; demand?: number; delivered?: number;
} = {}) {
  const { model = 'q4u', zdr = false, vacant = false, candidates = [miner('a')], demand = 1000, delivered = 0 } = options;
  const result = [];
  for (let i = 0; i < n; i++) {
    const pick = s.pick(model, zdr, vacant, candidates, demand, delivered, 0);
    if (pick) result.push(pick);
  }
  return result;
}

test('targets depend on vacancy and already funded completions, with pending picks counted once', () => {
  const s = new QualificationScheduler();
  expect(picks(s, 1000, { delivered: 37 })).toHaveLength(13);
  expect(picks(s, 1000, { delivered: 37 })).toHaveLength(0);
  expect(picks(s, 1000, { delivered: 37, vacant: true })).toHaveLength(50);
  s.resetPending();
  expect(picks(s, 500, { delivered: 99, vacant: true })).toHaveLength(1);
  s.resetPending();
  expect(picks(s, 500, { delivered: 100, vacant: true })).toHaveLength(0);
});

test('no candidate, zero demand and invalid evidence do not route', () => {
  const s = new QualificationScheduler();
  expect(picks(s, 100, { candidates: [] })).toEqual([]);
  expect(picks(s, 100, { demand: 0 })).toEqual([]);
  expect(picks(s, 100, { delivered: NaN })).toEqual([]);
  expect(picks(s, 100, { candidates: [miner('x', 'a', -1), miner('b', '', 1), miner('c', 'c', 3600, -1)] })).toEqual([]);
});

test('a burst is paced independently by model and tier; refresh never resets the pacing counter', () => {
  const s = new QualificationScheduler();
  expect(picks(s, 4)).toEqual([]);
  s.resetPending();
  expect(picks(s, 1)).toEqual(['a']);
  expect(picks(s, 4, { model: 'q38' })).toEqual([]);
  expect(picks(s, 4, { zdr: true })).toEqual([]);
  expect(picks(s, 1, { zdr: true })).toEqual(['a']);
  expect(picks(s, 1, { model: 'q38' })).toEqual(['a']);
  expect(picks(s, 100, { vacant: true })).toHaveLength(20);
});

test('a sparse lane can use its first fresh start after a quiet minute, respecting the hourly minimum', () => {
  const s = new QualificationScheduler();
  const offer = (now: number, delivered = 0) => s.pick('q38', false, false, [miner('a')], 3, delivered, now);
  expect(offer(0)).toBeUndefined();
  expect(offer(59_999)).toBeUndefined();
  expect(offer(119_999)).toBe('a');
  expect(offer(180_000)).toBeUndefined();
  s.resetPending();
  expect(offer(240_000, 1)).toBeUndefined();
  expect(offer(300_000)).toBe('a');
});

test('ten sibling keys share one operator allocation and rotate without multiplying priority', () => {
  const siblings = Array.from({length: 10}, (_, i) => miner('x' + i, 'operator'));
  const result = picks(new QualificationScheduler(), 500, { candidates: [...siblings, miner('y')], vacant: true });
  expect(result.filter(h => h === 'y')).toHaveLength(50);
  for (const c of siblings) expect(result.filter(h => h === c.hotkey)).toHaveLength(5);
});

test('operators receive opportunities proportional to eligible time and a fresh key cannot reset operator history', () => {
  const workload = picks(new QualificationScheduler(), 300, { vacant: true, candidates: [
    miner('a'), miner('b', 'b', 1800)
  ] });
  expect(workload.filter(h => h === 'a')).toHaveLength(40);
  expect(workload.filter(h => h === 'b')).toHaveLength(20);
  const fresh = { ...miner('new', 'operator'), operatorCompleted: 40 };
  expect(picks(new QualificationScheduler(), 5, { candidates: [fresh, miner('waiter', 'peer', 3600, 10)] })).toEqual(['waiter']);
});

test('failed picks are retried after refresh without starving peers or preferring reconnect order', () => {
  const s = new QualificationScheduler();
  const candidates = [miner('a1', 'a'), miner('a2', 'a'), miner('b')];
  const results = [];
  for (let i = 0; i < 4; i++) {
    results.push(...picks(s, 5, { candidates: candidates.reverse() }));
    s.resetPending();
  }
  expect(results).toEqual(['a1', 'b', 'a2', 'b']);
});
