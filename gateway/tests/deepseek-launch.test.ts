import {beforeAll, afterAll, expect, test} from 'bun:test';
import {DS1214} from '../src/deepseek1214';
import {DS_LAUNCH, inLaunch, launchInfo, launchStart} from '../src/deepseek-launch';
import {beatingNow, allocateV2, epochsFor, planRosterV2, qualification, requestMinimum, sizeTargets, validateV2, V2, type V2Candidate} from '../src/emissions-v2';
import {QualificationController, trialExclusion} from '../src/qualification-controller';
import {initializeTestDatabase, testDatabase} from './db';

const epoch=416220, ms=4320000, start=epoch*ms-2*86400000;
const ds=(id:string, patch:Partial<V2Candidate>={}):V2Candidate=>({
  hotkey:id,owner:'owner'+id,model:DS1214,launchActive:true,
  gpus:[1,2,3,4].map(n=>id+n),zdr:false,observedSlots:4,provenSlots:4,ceilingUnits:8,requests:50,
  success:1,p95Seconds:73,uptime7d:.97,sshPassRate:1,gpuWorkRate:.8,
  ttftP95Ms:850,ttftMedianMs:512,latencyBasis:'us',...patch
});
const sql=testDatabase();
beforeAll(async()=>{await initializeTestDatabase(sql)});
afterAll(()=>sql.close());

test('clock starts once at the first positive independent verdict, surviving restarts, retries and retention',async()=>{
  const record=(at:number,ok:boolean,n:number,verdict:string)=>sql`INSERT INTO subnet_load_tests
    (hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
    VALUES('a',${DS1214},${new Date(at)},${ok},${n},${n},8,4,'hw',${verdict},'[]','[]')`;
  await record(start-3,true,0,'fail');
  await record(start-2,false,2,'pass');
  await record(start-1,true,2,'unavailable');
  await record(start,true,4,'pass');
  expect(await launchStart(sql,start-1)).toBeUndefined();
  expect(await launchStart(sql,start+60000)).toBe(start);
  await sql`DELETE FROM subnet_load_tests`;
  await record(start+100,true,4,'pass');
  expect(await launchStart(sql,start+DS_LAUNCH.durationMs)).toBe(start);
  expect(launchInfo(undefined,start)).toMatchObject({phase:'awaiting_peer_test',launch_primary:2,launch_reserve:1,units_per_position:4});
  expect(inLaunch(start,start-1)).toBe(false);
  expect(inLaunch(start,start)).toBe(true);
  expect(inLaunch(start,start+7*86400000-1)).toBe(true);
  expect(launchInfo(start,start+7*86400000).phase).toBe('standard');
});

test('only the request threshold changes for verified DeepSeek during the promotion',()=>{
  const c=ds('a');
  expect(qualification(c)).toBeUndefined();
  expect(trialExclusion(c,new Set())).toContain('collected');
  expect(qualification({...c,requests:49})).toContain('49/50');
  expect(trialExclusion({...c,requests:49},new Set())).toBeNull();
  expect(requestMinimum({...c,model:'qwen/qwen4-35b-a3b'})).toBe(100);
  expect(qualification({...c,launchActive:false})).toContain('50/100');
  for(const patch of [{success:.98},{ttftP95Ms:null},{ttftP95Ms:6100},{p95Seconds:181},{unhealthy:true},{provenSlots:0},{gpus:[]}])
    expect(qualification({...c,...patch})).toBeDefined();
});

test('two Open primaries and one reserve, partial proof pays only proven units and all other targets stay unchanged',()=>{
  const baseline=sizeTargets([],undefined,epoch,ms);
  expect(baseline.some(t=>t.model===DS1214)).toBe(false);
  const targets=sizeTargets([{model:DS1214,tier:'open',p99:50,peak:80}],undefined,epoch,ms,{start,now:start});
  expect(targets.filter(t=>t.model!==DS1214)).toEqual(baseline);
  const seats=targets.filter(t=>t.model===DS1214);
  expect(seats).toHaveLength(1);
  expect(seats[0]).toMatchObject({tier:'open',primary:2,reserve:1});
  const large = ds('b',{provenSlots:8});
  const candidates = [ds('a',{provenSlots:2}),large,ds('c'),ds('d',{uptime7d:.91})];
  const plan=validateV2(planRosterV2(epoch,seats,candidates,{now:start}));
  expect(plan.members.map(m=>m.role)).toEqual(['primary','primary','reserve']);
  expect(plan.totalUnits).toBe(12);
  expect(plan.filledUnits).toBe(10);
  expect(plan.members.every(m=>m.units<=Math.min(4,m.proven))).toBe(true);
  const full=validateV2(planRosterV2(epoch,seats,[ds('a'),large,ds('c')],{now:start}));
  expect(full.filledUnits).toBe(12);
  const [first,second,third]=full.members;
  expect(()=>validateV2({...full,members:[first,second,{...third!,role:'primary'}]})).toThrow('invalid_deepseek_launch');
  const partial=validateV2(planRosterV2(epoch,seats,[ds('a'),large],{now:start}));
  expect(partial.members.map(m=>m.role)).toEqual(['primary','primary']);
  expect(partial.filledUnits).toBe(8);
  const peers=[...candidates.slice(0,3),ds('d',{uptime7d:1})];
  expect(beatingNow(partial,peers).size).toBe(0);
  expect(beatingNow(plan,peers).size).toBe(1);
  expect(planRosterV2(epoch+20,seats,peers,{now:start,previous:plan}).members.map(m=>m.hotkey)).not.toContain('d');
  expect(()=>validateV2({...plan,preparedAt:new Date(start+DS_LAUNCH.durationMs).toISOString()})).toThrow();
  const normal=sizeTargets([{model:DS1214,tier:'open',p99:10,peak:13}],targets,epoch+150,ms,{start,now:start+DS_LAUNCH.durationMs});
  const target=normal.find(t=>t.model===DS1214)!;
  expect(target.launchStartedAt).toBeUndefined();
  expect(target.primary).toBeGreaterThan(1);
});

test('20 clean epochs accelerate only launch credits, even after a model switch, with no early release of other balances',()=>{
  const run=(n:number,selected=true)=>allocateV2({epoch: 416198, pool:100000n,owner:'burn',scale:4,scores:new Map([['a',1],['b',1]]),
    inputs:[{hotkey:'c',cash:1000n,debit:0n}],pending:new Map([['a',700n],['b',500n]]),
    launch:{members:new Set(selected?['a']:[]),pending:new Map([['a',200n]]),vestEpochs:epochsFor(DS_LAUNCH.vestMs,ms)},
    streak:()=>n,vestEpochs:epochsFor(V2.vestMs,ms)});
  const at=(n:number,id='a',selected=true)=>run(n,selected).accounts.find(a=>a.hotkey===id)!;
  expect(at(19)).toMatchObject({vested:0n,released:0n,pending:19450n,launchPending:18950n});
  expect(at(20)).toMatchObject({vested:18750n,released:200n,pending:500n,launchPending:0n});
  expect(at(20,'a',false)).toMatchObject({vested:0n,released:200n,pending:19250n,launchPending:0n});
  expect(at(20,'b')).toMatchObject({vested:0n,released:0n,leftover:0n});
  expect(at(59,'b').vested).toBe(0n);
  expect(at(60,'b').vested).toBe(18750n);
  expect(at(0)).toMatchObject({forfeited:700n,launchPending:18750n,pending:18750n});
  expect(at(1,'c').usage).toBe(700n);
});

test('trial eligibility before first published DeepSeek roster requires a passing test',()=>{
  const ctl = new QualificationController();
  const plan = planRosterV2(epoch,[],[],{now:start});
  const c = ds('a',{requests:12});
  const stats = {demand:[{model:DS1214,zdr:false,count:20}],miners:[{
    model:DS1214,zdr:false,hotkey:'a',owner:c.owner,completed:0,onlineBuckets:[1],onlineSeconds:300,dayOnlineSeconds:300
  }]};
  ctl.update(plan,[{...c,awaitingPeer:true}],new Map(),stats,start,300);
  expect(ctl.lookup(c)?.trial_exclusion).toContain('independent');
  ctl.update(plan,[c],new Map(),stats,start+60000,300);
  expect(ctl.lookup(c)).toMatchObject({trial_exclusion:null, target_share:.1});
  expect(plan.targets).toEqual([]);
});
