import {afterAll,beforeAll,expect,test} from 'bun:test';
import {planRoster,rosterCapacity,rosterReadiness,rosterPreference,publicRoster,readRoster,PaidRosters,ROSTER_TARGETS,type RosterCandidate} from '../src/paid-roster';
import {allocateRewards} from '../src/miner-rewards';
import {initializeTestDatabase,testDatabase} from './db';

function completeCandidates():RosterCandidate[] {
  return ROSTER_TARGETS.flatMap((t,j)=>Array.from({length:t.primary+t.reserve},(_,i)=>({
    hotkey:`miner-${j}-${i}`,owner:`owner-${i}`,model:t.model,gpus:Array.from({length:t.gpuUnits},(_,g)=>`gpu-${j}-${i}-${g}`),
    observedSlots:t.slots,requests:100,success:1,p95Seconds:10+i,
  })));
}
const epoch=450000,ms=4320000;
test('all five plans include reserves, without extra rewards for advertising several models',()=>{
  const candidates=completeCandidates(),p=planRoster(epoch,candidates);
  expect(p.members.length).toBe(34);expect(p.totalUnits).toBe(49);expect(p.filledUnits).toBe(49);
  expect(p.models.map(m=>m.filledPrimary+m.filledReserve)).toEqual([10,10,5,4,5]);
  expect(rosterReadiness(p)).toEqual({ready:true,blockers:[]});
  const dup=candidates.map(c=>({...c,model:ROSTER_TARGETS[0].model}));
  const q=planRoster(epoch,[...candidates,...dup]);
  expect(new Set(q.members.map(m=>m.hotkey)).size).toBe(q.members.length);
  expect(q.members.flatMap(m=>m.gpus).length).toBe(new Set(q.members.flatMap(m=>m.gpus)).size);
  expect(planRoster(epoch,[...candidates].reverse(),0)).toEqual(planRoster(epoch,candidates,0));
});
test('insufficient coverage retains the previous policy; GLM is not silently omitted',()=>{
  expect(rosterReadiness(planRoster(epoch,[])).ready).toBe(false);
  const p=planRoster(epoch,completeCandidates().filter(c=>!c.model.startsWith('z-ai/')));
  expect(rosterReadiness(p).blockers).toContain('z-ai/glm-5.3-flash-uncensored:unfilled_positions');
  expect(rosterReadiness(p).ready).toBe(false);
  const mono=planRoster(epoch,completeCandidates().map(c=>({...c,owner:'one'})));
  expect(rosterReadiness(mono).ready).toBe(false);
});
test('unreliable, unobserved and duplicated GPUs do not buy a position',()=>{
  const c=completeCandidates()[0];
  for(const patch of [{requests:99},{success:.98},{p95Seconds:Infinity},{observedSlots:0},{gpus:['x','x']}])
    expect(planRoster(epoch,[{...c,...patch}]).members).toHaveLength(0);
  expect(planRoster(epoch,[c,{...c,hotkey:'other',owner:'other'}]).members).toHaveLength(1);
  expect(planRoster(epoch,[{...c,observedSlots:2}]).filledUnits).toBe(.5);
});
test('positions are bounded, owner-bound, uptime-adjusted and cannot mint duplicate GPU units',()=>{
  const p=planRoster(epoch,completeCandidates()),m=p.members[0],owners=new Map(p.members.map(m=>[m.hotkey,m.owner]));
  expect(rosterCapacity(p,{[m.hotkey]:{uptime:.5,gated:false}},owners).scores.get(m.hotkey)).toBe(m.units*500000);
  expect(rosterCapacity(p,{[m.hotkey]:{uptime:1,gated:true}},owners).scores.size).toBe(0);
  expect(rosterCapacity(p,{[m.hotkey]:{uptime:1,gated:false}},new Map()).scores.size).toBe(0);
  for(const patch of [{role:'bogus'},{gpus:[m.gpus[0],m.gpus[0]]},{slots:999},{units:999},{owner:''}])
    expect(()=>rosterCapacity({...p,members:[{...m,...patch} as any]}, {}, owners)).toThrow();
  expect(()=>rosterCapacity({...p,filledUnits:999},{},owners)).toThrow();
});
test('empty positions burn; usage-only miners retain the 70%-of-funded-usage ceiling',()=>{
  const p=planRoster(epoch,[completeCandidates()[0]]),m=p.members[0];
  const paid=rosterCapacity(p,{[m.hotkey]:{uptime:1,gated:false}},new Map([[m.hotkey,m.owner]]));
  const r=allocateRewards(98_000_000n,[{hotkey:m.hotkey,capacity:paid.scores.get(m.hotkey)!,cash:0n,debit:0n},
    {hotkey:'overflow',capacity:0,cash:10_000_000n,debit:0n}],'burn',new Map(),paid.scale);
  expect(r.accounts.find(a=>a.hotkey===m.hotkey)!.base).toBe(1_500_000n);
  expect(r.accounts.find(a=>a.hotkey==='overflow')!.usage).toBe(7_000_000n);
  expect(r.accounts.find(a=>a.hotkey==='overflow')!.base).toBe(0n);
  expect(r.burned).toBe(89_500_000n);
});
test('routing uses primary, reserve, then eligible overflow without adding privacy-filtered miners',()=>{
  const p=planRoster(epoch,completeCandidates()),model=ROSTER_TARGETS[0].model;
  const a=p.members.find(m=>m.model===model&&m.role==='primary')!,b=p.members.find(m=>m.model===model&&m.role==='reserve')!;
  const owner=(h:string)=>p.members.find(m=>m.hotkey===h)?.owner;
  const free:[string,number][]=[[a.hotkey,256],[b.hotkey,256],['overflow',10]];
  expect(rosterPreference(free,undefined,model,()=>0,owner)).toEqual(free);
  expect(rosterPreference(free,p,model,()=>0,owner)).toEqual([[a.hotkey,4]]);
  expect(rosterPreference(free,p,model,h=>h===a.hotkey?4:0,owner)).toEqual([[b.hotkey,4]]);
  expect(rosterPreference(free,p,model,()=>4,owner)).toEqual([['overflow',10]]);
  expect(rosterPreference([['overflow',10]],p,model,()=>0,owner)).toEqual([['overflow',10]]);
  expect(rosterPreference(free,p,model,()=>0,()=>undefined)).toEqual(free);
  const other=p.members.find(m=>m.model!==model)!;
  expect(rosterPreference([[other.hotkey,256],['overflow',10]],p,model,()=>0,owner)).toEqual([['overflow',10]]);
});
test('public plan omits operator identities and GPU identifiers',()=>{
  const pub=publicRoster(planRoster(epoch,completeCandidates()));
  expect(pub.members.every(m=>!('owner' in m)&&!('gpus'in m))).toBe(true);
  expect(pub.ready).toBe(true);
});
const sql=testDatabase();
beforeAll(()=>initializeTestDatabase(sql));
afterAll(()=>sql.close());
test('replay requires publication before the epoch and a matching epoch identity',async()=>{
  const p=planRoster(epoch,completeCandidates());
  await sql`INSERT INTO subnet_paid_rosters(epoch,published_at,plan) VALUES(${epoch},${new Date(epoch*ms-1000)},${JSON.stringify(p)}::text::jsonb)`;
  expect(await readRoster(sql,epoch,ms)).toEqual(p);
  await sql`UPDATE subnet_paid_rosters SET published_at=${new Date(epoch*ms)} WHERE epoch=${epoch}`;
  expect(await readRoster(sql,epoch,ms)).toBeUndefined();
  await sql`UPDATE subnet_paid_rosters SET published_at=${new Date(epoch*ms-1000)},plan=${JSON.stringify({...p,epoch:epoch+1})}::text::jsonb WHERE epoch=${epoch}`;
  await expect(readRoster(sql,epoch,ms)).rejects.toThrow('invalid_paid_roster_epoch');
  await sql`DELETE FROM subnet_paid_rosters WHERE epoch=${epoch}`;
});
test('an empty next-epoch roster is frozen, remains inactive and is not regenerated',async()=>{
  let now=epoch*ms-86_400_000-600000;
  const manager=new PaidRosters(sql,epoch,ms,()=>[],()=>now);
  await manager.refresh();expect(manager.preview!.members).toHaveLength(0);
  expect(await readRoster(sql,epoch,ms)).toEqual(manager.preview);
  const frozen=manager.preview;
  expect(manager.view().upcoming?.epoch).toBe(epoch);
  expect((await readRoster(sql,epoch+19,ms))?.members).toEqual(frozen?.members);
  expect(await readRoster(sql,epoch+20,ms)).toBeUndefined();
  now+=301000;await manager.refresh();expect(manager.preview).toEqual(frozen);
  now=epoch*ms+1000;await manager.refresh();expect(manager.active()).toBeUndefined();
  expect(manager.view().activation).toContain('previous allocation');
});

test('qualification admits just one of twenty selections and rotates eligible owners',()=>{
  const manager=new PaidRosters(sql,epoch,ms,()=>[],()=>123);
  const candidate=completeCandidates()[0];
  Object.assign(manager,{lastPreview:123,candidates:['a','b','blocked'].map(h=>({...candidate,owner:h,hotkey:h,requests:0}))});
  const choices=Array.from({length:40},()=>manager.trial(candidate.model,[['a',4],['b',4]]));
  expect(choices.filter(Boolean)).toEqual(['a','b']);
  expect(choices[19]).toBe('a');
});
test('a missed notice window cannot publish a late assignment',async()=>{
  const first=epoch+100;
  const manager=new PaidRosters(sql,first,ms,()=>[],()=>first*ms-1);
  await manager.refresh();
  expect(await readRoster(sql,first,ms)).toBeUndefined();
  expect(manager.view().upcoming).toBeNull();
});
