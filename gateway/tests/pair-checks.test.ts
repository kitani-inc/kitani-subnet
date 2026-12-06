import {test,expect} from 'bun:test';
import {candidatePairs,PairChecks,registeredCapacitySlots, type RoundEvidence, type CapacitySlot} from '../src/pair-checks';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const HOUR = 3_600_000;
const slots = (keys=['a','b']): CapacitySlot[] => keys.map(hotkey=>({hotkey,model:'m',peer:'shared',owner:'owner',slots:2,gpu:'example'}));

test('clean schedules survive restart, rotate endpoints across models, and become due again', () => {
  let time = 0;
  const dir = mkdtempSync(join(tmpdir(),'capacity-schedule-'));
  const file = join(dir,'schedule.sqlite');
  const open = () => new PairChecks(()=>time, new Database(file,{create:true}));
  let checks = open();
  try {
    const p = checks.next(slots(),'m')!;
    expect(p.schedule_reason).toBe('new_pair');
    checks.record(p,measurement(p.keys,0.9,[0.9,0.9]));
    checks.db.close(); checks = open();
    const others = slots(['b','c']).map(s=>({...s,model:'other'}));
    time = HOUR;
    expect(checks.next([...slots(),...others],'m')).toBeUndefined();
    time = 6*HOUR;
    expect(checks.next([...slots(),...others],'m')?.model).toBe('other');
    time = 71*HOUR;
    expect(checks.next(slots(),'m')).toBeUndefined();
    time = 72*HOUR;
    expect(checks.next(slots(),'m')?.schedule_reason).toBe('periodic');
    expect(JSON.stringify(checks.db.query('SELECT * FROM capacity_pairs').all())).not.toContain('shared');
  } finally { checks.db.close(); rmSync(dir,{force:true,recursive:true}); }
});

test('IP, coldkey, GPU and slot changes requeue a clean pair even when the kind of match stays the same', () => {
  for (const changed of [{peer:'other-net'},{owner:'new-owner'},{gpu:'changed'},{slots:3}]) {
    let time = 0;
    const checks = new PairChecks(()=>time);
    const p = checks.next(slots())!;
    checks.record(p,measurement(p.keys,0.9,[0.9,0.9]));
    const replacement = slots().map(s=>({...s,...changed}));
    time = HOUR/4;
    expect(checks.next(replacement)).toBeUndefined();
    time = HOUR/2;
    expect(checks.next(replacement)?.schedule_reason).toBe('setup_changed');
    checks.db.close();
  }
});

test('losing both links, reverting a detected change, or replacing an eligible hotkey gets a fresh test', () => {
  let time = 0;
  const checks = new PairChecks(()=>time);
  const p = checks.next(slots())!;
  checks.record(p,measurement(p.keys,0.5,[0.5,0.5]));
  const changed = slots().map(s=>({...s,owner:s.hotkey,peer:s.hotkey}));
  time = HOUR/2;
  const historical = checks.next(changed)!;
  expect(historical).toMatchObject({match:'previous_nomination',schedule_reason:'setup_changed'});
  expect(checks.record(historical,measurement(p.keys,0.5,[0.5,0.5]))).toBe('measured');
  time += HOUR/4;
  expect(checks.next(slots())).toBeUndefined();
  time += HOUR/4;
  expect(checks.next(changed)?.schedule_reason).toBe('setup_changed');
  time += 6*HOUR;
  expect(checks.next(slots(['a','new']))).toMatchObject({keys:['a','new'],schedule_reason:'new_pair'});
});

test('interrupted comparisons back off and one slow endpoint cannot generate a referral', () => {
  let time = 0;
  const checks = new PairChecks(()=>time);
  const p = checks.next(slots())!;
  checks.record(p,measurement(p.keys,0.5,[0.5,0.5]));
  time += HOUR/2;
  expect(checks.next(slots())?.schedule_reason).toBe('confirmation');
  expect(checks.record(p,measurement(p.keys,null,null))).toBe('inconclusive');
  time += HOUR;
  expect(checks.next(slots(),'m')).toBeUndefined();
  time += 5*HOUR;
  expect(checks.next(slots())?.schedule_reason).toBe('retry');
  expect(checks.record(p,measurement(p.keys,0.6,[0.5,0.99]))).toBe('unconfirmed_pair_contention');
  time += HOUR;
  expect(checks.next(slots(),'m')).toBeUndefined();
});

test('confirmation evidence and the reported episode survive restart and a failed enqueue', () => {
  let time=0, alerts=0;
  const dir=mkdtempSync(join(tmpdir(),'capacity-episode-'));
  const open=()=>new PairChecks(()=>time,new Database(join(dir,'schedule.sqlite'),{create:true}));
  let checks=open();
  try {
    const measure=() => {
      const p=checks.next(slots())!;
      return checks.record(p,measurement(p.keys,0.55,[0.55,0.55]), rounds=>{
        expect(rounds).toHaveLength(3);
        alerts++;
      });
    };
    expect(measure()).toBe('measured');
    checks.db.close(); checks=open(); time+=HOUR/2;
    expect(measure()).toBe('measured');
    time+=HOUR/2;
    const p=checks.next(slots())!;
    expect(()=>checks.record(p,measurement(p.keys,0.55,[0.55,0.55]),()=>{throw Error('disk');})).toThrow('disk');
    expect(checks.record(p,measurement(p.keys,0.55,[0.55,0.55]),()=>{alerts++;})).toBe('capacity_review');
    checks.db.close(); checks=open(); time+=72*HOUR;
    expect(measure()).toBe('already_in_review');
    expect(alerts).toBe(1);
  } finally {checks.db.close();rmSync(dir,{force:true,recursive:true});}
});

test('unstable solo baselines pause follow-ups; a new configuration requires three comparable measurements', () => {
  let time=0;
  const checks=new PairChecks(()=>time);
  const measure=(s:CapacitySlot[], rate:number) => {
    const p=checks.next(s)!;
    return checks.record(p,measurement(p.keys,0.55,[0.55,0.55],rate));
  };
  const before=slots(), after=slots().map(s=>({...s,peer:'changed'}));
  expect(measure(before,100)).toBe('measured'); time+=HOUR/2;
  expect(measure(before,100)).toBe('measured'); time+=HOUR/2;
  expect(measure(after,200)).toBe('measured'); time+=HOUR/2;
  expect(measure(after,100)).toBe('measured'); time+=HOUR/2;
  expect(measure(after,100)).toBe('unstable_solo_baseline'); time+=6*HOUR;
  expect(measure(after,110)).toBe('capacity_review');
});

test('random observations rotate among rested endpoints and cannot bypass pair cooldowns', () => {
  let time=0;
  const checks=new PairChecks(()=>time);
  const independent=slots(['a','b','c','d']).map(s=>({...s,peer:s.hotkey,owner:s.hotkey}));
  const a=checks.next(independent,'m')!;
  const b=checks.next(independent,'m')!;
  expect(a.mode).toBe('sampled_inference_pair');
  expect(new Set([...a.keys,...b.keys]).size).toBe(4);
  time=6*HOUR;
  expect(checks.next(independent.filter(s=>a.keys.includes(s.hotkey)),'m')).toBeUndefined();
  time=72*HOUR;
  expect(checks.next(independent,'m')?.mode).toBe('sampled_inference_pair');
});

test('the scheduler re-reads registry owners and skips unavailable keys and departed sessions',async () => {
  let reads=0;
  const result=await registeredCapacitySlots(()=>++reads===1 ? slots(['a','b','c']) : slots(['a','b','d']),
    async key => key==='b' ? false : {owner:'current-chain-owner'});
  expect(result).toEqual([{...slots(['a'])[0],owner:'current-chain-owner'}]);
});

test('a previously unrelated random pair needs three qualifying rounds before it can alert', () => {
  let time=0, alerts=0;
  const checks=new PairChecks(()=>time);
  const different=slots().map(s=>({...s,peer:s.hotkey,owner:s.hotkey}));
  for (const expected of ['rotating_sample','previous_nomination','previous_nomination'] as const) {
    const p=checks.next(different,'m')!;
    expect(p.match).toBe(expected);
    checks.record(p,measurement(p.keys,0.55,[0.55,0.55]),()=>{alerts++;});
    time+=HOUR/2;
  }
  expect(alerts).toBe(1);
  expect(checks.next(different,'m')).toBeUndefined();
});

test('routine probes choose an untested operator before more hotkeys on the same network', () => {
  const checks=new PairChecks(()=>0);
  const a=slots(['a','b','c','d']);
  const z=slots(['y','z']).map(s=>({...s,owner:'other',peer:'other'}));
  const picked=checks.next([...a,...z])!;
  expect(picked.keys).toEqual(['a','b']);
  expect(checks.next([...a,...z])?.keys).toEqual(['y','z']);
});
