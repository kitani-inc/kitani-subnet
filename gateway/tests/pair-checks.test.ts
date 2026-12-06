import {test,expect} from 'bun:test';
import {candidatePairs,PairChecks,sampleInferencePair, type RoundEvidence} from '../src/pair-checks';
function measurement(keys: string[], ratio: number | null, retained: number[] | null, rate = 100): RoundEvidence {
  return {
    status: ratio === null ? 'inconclusive' : 'measured', ratio, retained_rates: retained, streams_per_key: 1,
    observed_at: '2026-12-05T00:00:00Z', endpoints: keys.map(hotkey => ({hotkey, owner:null, reported_gpu:null})),
    runs: keys.map(hotkey => ({phase:'solo', output_tokens_per_wall_second:rate, within_target_tokens_per_wall_second:null,
      elapsed_ms:100, samples:[{hotkey, completed:true, elapsed_ms:100, first_content_ms:10, tokens:10}]})),
  };
}
test('only same-model shared-address or same-owner peers are nominated, once per pair', () => {
  const slot = (hotkey:string, peer:string, owner:string, model='m') => ({hotkey,peer,owner,model});
  const slots = [slot('a','ip-a','owner1'), slot('b','ip-a','owner1'), slot('c','ip-c','owner1'),
    slot('d','ip-a','owner2'), slot('e','ip-e','owner3'), slot('f','ip-a','owner1','other')];
  const pairs = candidatePairs([...slots,slots[0]],0);
  expect(pairs).toHaveLength(5);
  expect(pairs).toContainEqual({model:'m',keys:['a','b'],match:'same_address_and_owner'});
  expect(pairs).toContainEqual({model:'m',keys:['a','c'],match:'same_owner'});
  expect(pairs).toContainEqual({model:'m',keys:['b','d'],match:'same_address'});
  expect(JSON.stringify(pairs)).not.toContain('ip-a');
  expect(candidatePairs([slot('a','','unknown'),slot('b','','unknown')])).toBeEmpty();
  const large = Array.from({length:20},(_,i)=>slot(String(i),'shared',''));
  expect(candidatePairs(large,0)).toHaveLength(20);
  expect(candidatePairs(large,1)).not.toEqual(candidatePairs(large,0));
});

test('independent pairs need three completed low ratios; failures never become zero',()=>{
 let now=0;const scheduler=new PairChecks(()=>now);
 const pairs=candidatePairs(['a','b','c','d'].map((hotkey,i)=>({hotkey,model:'m',peer:i<2?'first':'second'})));
 for(let i=0;i<3;i++){
  const a=scheduler.select(pairs)!;expect(a.keys).toEqual(['a','b']);
  expect(scheduler.record(a,measurement(a.keys,0.55,[0.55,0.55]))).toBe(i===2?'capacity_review':'measured');
  const b=scheduler.select(pairs)!;expect(b.keys).toEqual(['c','d']);
  expect(scheduler.record(b,measurement(b.keys,null,null))).toBe('inconclusive');
  expect(scheduler.select(pairs)).toBeUndefined();now+=1800_000;
 }
 now+=86400_000;expect(scheduler.record(scheduler.select(pairs)!,measurement(pairs[0].keys,0.50,[0.50,0.50]))).toBe('measured');
});

test('one constrained endpoint and inconclusive rounds break the review streak',()=>{
 let now=0; const scheduler=new PairChecks(()=>now);
 const pairs=candidatePairs(['a','b'].map(hotkey=>({hotkey,model:'m',peer:'shared'})));
 const record=(retained:number[]|null)=>{
   const pair=scheduler.select(pairs)!; now+=1800_000;
   return scheduler.record(pair,measurement(pair.keys,0.55,retained));
 };
 expect(record([0.50,0.53])).toBe('measured');
 expect(record([0.50,0.53])).toBe('measured');
 expect(record([0.46,0.99])).toBe('unconfirmed_pair_contention');
 expect(record([0.50,0.53])).toBe('measured');
 expect(record(null)).toBe('inconclusive');
 for(const expected of ['measured','measured','capacity_review'])
   expect(record([0.50,0.53])).toBe(expected);
});

test('all unordered pairs of idle routes are equally likely; a hotkey cannot be paired with itself', () => {
  const keys = ['a', 'b', 'c', 'd', 'b'], counts = new Map<string, number>();
  for (let first = 0; first < 4; first++) for (let next = 0; next < 3; next++) {
    const choices = [first, next];
    const pair = sampleInferencePair('m', keys, bound => {
      const draw = choices.shift()!;
      expect(draw).toBeLessThan(bound);
      return draw;
    })!;
    expect(pair.eligibleRoutes).toBe(4);
    expect(new Set(pair.keys).size).toBe(2);
    const key = pair.keys.sort().join('');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  expect([...counts.keys()].sort()).toEqual(['ab', 'ac', 'ad', 'bc', 'bd', 'cd']);
  expect([...counts.values()]).toEqual([2, 2, 2, 2, 2, 2]);
  expect(sampleInferencePair('m', ['a', 'a'])).toBeUndefined();
});

test('address nominations alternate with uniform observations and missing nominations leave room for a sample', () => {
  let now = 0, nominations = 0;
  const checks = new PairChecks(() => now);
  const due = () => { nominations++; return candidatePairs(['a', 'b'].map(hotkey => ({model:'m', peer:'nat', hotkey}))); };
  const sample = () => sampleInferencePair('model-on-gateway', ['x', 'y'], () => 0);
  expect(checks.next(due, sample)).toMatchObject({ mode:'automatic_pair', keys:['a', 'b'] });
  expect(checks.next(due, sample)).toMatchObject({ mode:'sampled_inference_pair', reason:'uniform_idle_routes', keys:['x', 'y'] });
  expect(nominations).toBe(1);
  expect(checks.next(due, sample)).toMatchObject({ mode:'sampled_inference_pair', reason:'no_due_nomination', model:'model-on-gateway' });
  expect(checks.record(sample()!, measurement(['x','y'], 0.1, [0.1, 0.1]))).toBe('inconclusive');
  now += 1800_000;
  expect(checks.next(due, sample)?.mode).toBe('automatic_pair');
  now += 1800_000;
  expect(checks.next(due, () => undefined)?.mode).toBe('automatic_pair');
  expect(checks.next(due)).toBeUndefined();
});

test('changing solo baselines defer review and a stable episode generates one alert', () => {
  let clock = 0;
  const checks = new PairChecks(() => clock);
  const pairs = candidatePairs(['a','b'].map(hotkey=>({model:'m',hotkey,peer:'nat'})));
  const record = (speed:number) => {
    const pair = checks.select(pairs)!;
    clock += 1800_000;
    return checks.record(pair, measurement(pair.keys,0.55,[0.55,0.55],speed));
  };
  expect(record(200)).toBe('measured');
  expect(record(100)).toBe('measured');
  expect(record(100)).toBe('unstable_solo_baseline');
  expect(record(110)).toBe('capacity_review');
  expect(checks.evidence(pairs[0])).toHaveLength(3);
  checks.markReported(pairs[0]);
  expect(record(100)).toBe('already_in_review');
});
