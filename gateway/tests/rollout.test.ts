import { test,expect } from 'bun:test';
import { rollout, STABLE, POLICY_START } from '../src/rollout';
import { countVersionSamples } from '../src/version-weights';
import { allocateV2, sizeTargets, requiredPositions, type TierTarget } from '../src/emissions-v2';

const day=86400000;
const keys='abcdefghijkmnopqrstuvwxyz'.split('').slice(0,10);
const owner=(key:string)=>'5'+key.repeat(47);
const stats=Object.fromEntries(keys.map(k=>[k,{uptime:1,gated:false}]));
const sample=(k:string,v:string)=>({hotkey:k,kind:'liveness',ok:true,detail:'miner_version='+v+';readiness_v1='+owner(k)+',30'});
const observations=(n:number)=>keys.flatMap((k,i)=>Array(4).fill(sample(k,i<n?STABLE.version:'0.2.5')));
const policy=(n:number,age=day)=>rollout(observations(n),stats,new Map(),POLICY_START+age);
test('24h notice, adoption boundaries, and seven-day eligibility',()=>{
  expect(policy(10,day-1).cut).toBe(0);
  expect(policy(6).cut).toBe(0);
  expect(policy(7).cut).toBe(50);
  expect(policy(8).cut).toBe(50);
  expect(policy(9).cut).toBe(75);
  expect(policy(10,7*day-1).exclude).toBeFalse();
  expect(policy(7,7*day).exclude).toBeTrue();
  expect(policy(6,8*day).exclude).toBeFalse();
});
test('linked owners, uncertain identities and unhealthy upgrades cannot force cuts',()=>{
  const at=POLICY_START+8*day;
  const checks=observations(10);
  expect(rollout(checks,stats,new Map(keys.map(k=>[owner(k),'one'])),at).active).toBe(1);
  expect(rollout(checks,stats,undefined,at).cut).toBe(0);
  expect(rollout(checks,{...stats,a:{uptime:.1,gated:true}},new Map(),at).exclude).toBeFalse();
  expect(rollout(checks,stats,new Map(),at,STABLE,POLICY_START,15).paused).toBeTrue();
  expect(rollout([...observations(7),sample('a','9.9.9')],stats,new Map(),at).cut).toBe(0);
});
const base={epoch:416214,pool:1000000n,owner:'burn',scale:20,scores:new Map(keys.map(k=>[k,1])),
  inputs:keys.map(hotkey=>({hotkey,cash:10000n,debit:0n})),streak:()=>60,vestEpochs:60};
test('vacancies draw only from capacity remaining after release, then rollover burns half',()=>{
  for(const due of [0n,100000n,500000n]){
    const pending=new Map([['x',due]]);
    const before=allocateV2({...base,pending});
    const a=allocateV2({...base,pending,vacancyScale:10});
    expect(a.released).toBe(before.released);
    expect(a.vacancyBurn).toBe(375000n-a.released);
    expect(a.usage).toBe(70000n);
    expect(a.policyBurn).toBe(90000n);
    expect(a.burned).toBe(a.vacancyBurn+a.policyBurn);
  }
  expect(allocateV2({...base,vacancyScale:0}).vacancyBurn).toBe(0n);
  expect(()=>allocateV2({...base,vacancyScale:11})).toThrow();
});
test('cuts prorate capacity, traffic and rollover but protect earlier releases and other miners',()=>{
  for(const n of [8,9]){
    const samples=countVersionSamples(observations(n),policy(n));
    const args={...base,pending:new Map([['j',50000n]]),vacancyScale:10};
    const a=allocateV2({...args,samples}), before=allocateV2(args);
    const old=a.accounts.find(x=>x.hotkey==='j')!;
    expect(old.released).toBe(50000n);
    expect(old.credit).toBe(n===8?18750n:9375n);
    expect(old.usage).toBe(n===8?3500n:1750n);
    expect(old.leftover).toBe(n===8?4500n:2250n);
    expect(a.accounts[0]).toEqual(before.accounts[0]);
    expect(a.burned-before.burned).toBe(a.withheld);
    expect(a.weights.reduce((s,w)=>s+w.weight,0)).toBeCloseTo(1,10);
  }
});
const epoch=416234, ms=4320000;
const t:TierTarget={model:'qwen/qwen4-35b-a3b',tier:'open',primary:10,reserve:1,p99:0,peak:12,slots:4,gpuUnits:1};
const next=(p:TierTarget,e=epoch)=>sizeTargets([p],[p],e,ms).find(x=>x.model===p.model&&x.tier===p.tier)!;
test('low demand avoids adding reserves during a primary notice, growth keeps peak coverage',()=>{
  expect(next(t).reserve).toBe(1);
  const due=next(next(t),epoch+140);
  expect(due.reserve).toBe(3);
  for(let peak=0;peak<=80;peak++){
    const x=next({...t,peak});
    expect(x.reserve).toBeGreaterThanOrEqual(1);
    expect((x.primary+x.reserve)*4).toBeGreaterThanOrEqual(1.25*peak);
  }
});
test('deeper low-demand reduction needs its own seven days notice and cancels on rebound',()=>{
  const p={...t,primary:2,reserve:10,peak:2,shrink:{primary:1,reserve:5,noticedEpoch:epoch-20,effectiveEpoch:epoch+120}};
  const x=next(p);
  expect(x.reserveNotice?.effectiveEpoch).toBe(epoch+140);
  const y=next(x,epoch+120);
  expect(y.reserve).toBe(5);
  expect(next(y,epoch+140).reserve).toBe(1);
  expect(next({...y,peak:28},epoch+140).reserve).toBe(requiredPositions(4,0,28).reserve);
});
