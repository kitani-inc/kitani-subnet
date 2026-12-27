import { expect,test } from 'bun:test';
import { LivenessSchedule } from '../src/liveness-schedule';
import { expectedLivenessChecks } from '../src/scoring';

test('four deployment drains in one 72-minute epoch preserve genuine probe opportunities',async()=>{
  const start=Date.parse('2026-12-18T15:36:00Z'), step=300000;
  const windows=[['16:10:40','16:12:01'],['16:28:10','16:29:29'],['16:32:20','16:33:36'],['16:39:33','16:40:59']]
    .map(pair=>pair.map(t=>Date.parse('2026-12-18T'+t+'Z')));
  for(const jitter of [0,.1,.5,.999]) {
    let now=start;
    const times:number[]=[];
    let schedule:LivenessSchedule|undefined;
    for(;now<start+4320000;now+=1000){
      if(windows.some(([a,b])=>now>=a && now<b)){schedule=undefined;continue;}
      schedule??=new LivenessSchedule(step,()=>now,()=>jitter);
      await schedule.tick(()=>['miner'],async(a,b)=>times.some(t=>t>=a && t<b)?['miner']:[],async()=>{times.push(now);});
    }
    expect(new Set(times.map(t=>Math.floor(t/step))).size).toBe(times.length);
    expect(times.length).toBeGreaterThanOrEqual(expectedLivenessChecks(360,300));
  }
});

test('restart never retries a recorded failure or credits an absent miner, even on database retry',async()=>{
  let now=10000;
  const schedule=new LivenessSchedule(300000,()=>now,()=>0);
  const keys=()=>['failed','passed','new'];
  const probes:string[]=[];
  const probe=async(key:string)=>{probes.push(key);};
  await expect(schedule.tick(keys,async()=>{throw Error('db');},probe)).rejects.toThrow('db');
  expect(probes).toEqual([]);
  const recorded=async()=>['failed','passed'];
  await schedule.tick(keys,recorded,probe);
  await schedule.tick(()=>[],recorded,probe);
  await schedule.tick(keys,recorded,probe);
  expect(probes).toEqual(['new']);
  now+=300000;
  await schedule.tick(()=>['failed'],recorded,probe);
  expect(probes).toEqual(['new','failed']);
});

test('a full-slot hold earns nothing, and the next slot retains its own jitter', async () => {
  let now=0, held=true;
  const schedule=new LivenessSchedule(300_000,()=>now,()=>0.5);
  const sent:number[]=[];
  const tick=()=>schedule.tick(()=>['a'],async()=>[],async()=>{
    if (held) return 'held' as const;
    sent.push(now);
    return 'recorded' as const;
  });
  for (;now<300_000;now+=1000) await tick();
  held=false;
  await tick();
  expect(sent).toEqual([]);
  now=375_000;
  await tick();
  await tick();
  expect(sent).toEqual([375_000]);
});

test('a late deferred probe reserves both the in-flight and recording slots', async () => {
  let now=10_000, held=true, sent=0;
  const schedule=new LivenessSchedule(300_000,()=>now,()=>0);
  const pending=Promise.withResolvers<void>();
  const tick=()=>schedule.tick(()=>['a','a'],async()=>[],async()=>{
    if (held) return 'held' as const;
    sent++;
    await pending.promise;
    return 'recorded' as const;
  });
  await tick();
  held=false;
  now=299_000;
  await tick();
  now=301_000;
  await tick();
  pending.resolve();
  await Bun.sleep(0);
  now=350_000;
  await tick();
  expect(sent).toBe(1);
  now=600_000;
  await tick();
  expect(sent).toBe(2);
});

test('a hold is per miner and a disconnect after dispatch does not reopen the slot', async () => {
  let now=0, held=true;
  const schedule=new LivenessSchedule(300_000,()=>now,()=>0);
  const sent:string[]=[];
  const tick=(keys:string[])=>schedule.tick(()=>keys,async()=>[],async key=>{
    if (key==='held' && held) return 'held' as const;
    sent.push(key);
    // No result after dispatch, e.g. draining while waiting for a response.
  });
  await tick(['held','other']);
  expect(sent).toEqual(['other']);
  now+=15_000;
  held=false;
  await tick(['held','other']);
  await tick([]);
  await tick(['held','other']);
  expect(sent).toEqual(['other','held']);
});
