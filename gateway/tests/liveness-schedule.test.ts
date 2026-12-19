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
