import {test,expect} from 'bun:test';
import {qualification,V2_POLICY,type V2Candidate,type V2Roster} from '../src/emissions-v2';
import {QualificationController,SN132_TRIAL_EPOCH,trialExclusion,type RecoveryTicket} from '../src/qualification-controller';
import {PaidRostersV2} from '../src/roster-v2';
import type {QualificationEvidence} from '../src/qualification-evidence';

const model='qwen/qwen4-35b-a3b', ms=4320000, epoch=SN132_TRIAL_EPOCH, now=ms*epoch;
const candidate=(hotkey:string,person=hotkey)=>({hotkey,owner:hotkey,model,person,gpus:[hotkey],zdr:false,
  requests:64,dayCompleted:12,concentrated:true,provenSlots:4,ceilingUnits:1,ttftP95Ms:null} as V2Candidate);
function fixture(full=false) {
  const plan={policy:V2_POLICY,epoch,preparedAt:'2026-12-12T00:00:00Z',targets:[{model,tier:'open',primary:1,reserve:1,slots:4,gpuUnits:1}],
    members:[{hotkey:'paid',tier:'open',model,units:full?2:1}]} as V2Roster;
  const candidates=[candidate('a','same'),candidate('b','same'),candidate('c'),candidate('paid'),{...candidate('bad'),provenSlots:0}];
  const stats:QualificationEvidence={demand:[{model,zdr:false,count:100}],miners:candidates.map(c=>({
    hotkey:c.hotkey,model,owner:c.owner,zdr:false,completed:0,onlineBuckets:[1,2],onlineSeconds:600,dayOnlineSeconds:7200}))};
  return {plan,candidates,stats};
}
test('verified siblings share one turn, saturation uses units, no penalties for payer concentration',()=>{
  for(const full of [true,false]){
    const {plan,candidates,stats}=fixture(full), controller=new QualificationController();
    controller.update(plan,candidates,new Map(),stats,now,300);
    expect(controller.lookup(candidates[0])).toMatchObject({qualification_rate_per_hour:6,estimated_hours_remaining:6,
      waiting_operators:2,target_share:full?.05:.1});
    const available=new Set(candidates.map(c=>c.hotkey));
    const picks=Array.from({length:100},()=>controller.pick(model,false,available,now)).filter(Boolean);
    expect(picks.length).toBe(full?5:10);
    expect(picks.filter(x=>x==='c').length).toBeGreaterThanOrEqual(Math.floor(picks.length/2));
    expect(picks.every(x=>['a','b','c'].includes(x!))).toBe(true);
    expect(controller.pick(model,true,available,now)).toBeUndefined();
  }
});
test('a disconnected sibling retains credit across restart without multiplying time',()=>{
  const {plan,candidates,stats}=fixture();
  candidates.shift();
  stats.miners[0].completed=9;
  const controller=new QualificationController();
  controller.update(plan,candidates,new Map([['a','same']]),stats,now,300);
  const picks=Array.from({length:25},()=>controller.pick(model,false,new Set(['b','c']),now)).filter(Boolean);
  expect(picks).toEqual(['c']);
});
test('next epoch switches policy and rejects changed owners and stale data',()=>{
  const {plan,candidates,stats}=fixture();
  let time=now-1,owner='changed';
  const roster=new PaidRostersV2(null as never,epoch-100,ms,()=>[{hotkey:'a',owner,models:[model]}],
    {qualificationFrom:epoch,livenessSeconds:300,barMs:6000},()=>time);
  roster.current=plan;
  roster['currentAsOf']=epoch;
  roster['lastPreview']=time;
  roster['context']={wallets:[],persons:new Map()};
  roster['candidates']=candidates;
  roster['trials'].update(plan,candidates,new Map(),stats,time,300);
  const trials=(n:number)=>Array.from({length:n},()=>roster.trial(model,[['a',1]])).filter(Boolean);
  expect(trials(20)).toEqual(['a']);
  time++;
  expect(trials(20)).toEqual([]);
  owner='a';
  expect(trials(5)).toEqual(['a']);
  time+=181000;
  expect(trials(20)).toEqual([]);
});

test('provisional evidence cannot bypass a seat exclusion, health check or GPU ceiling',()=>{
  const c={...candidate('a'),provenSlots:0,trialOnly:true};
  expect(trialExclusion(c,new Set())).toBeNull();
  expect(trialExclusion(c,new Set(['a']))).toBeTruthy();
  expect(trialExclusion({...c,unhealthy:true},new Set())).toBeTruthy();
  expect(trialExclusion({...c,ceilingUnits:0},new Set())).toBeTruthy();
  expect(trialExclusion({...c,trialOnly:false},new Set())).toBeTruthy();
});

test('only healthy near-bar latency misses can recover, without waiving other requirements',()=>{
  const c={...candidate('a'),requests:133,success:1,p95Seconds:97,ttftP95Ms:6220,ttftMedianMs:750};
  expect(trialExclusion(c,new Set())).toBeNull();
  expect(trialExclusion(c,new Set(),5000)).toBeTruthy();
  expect(trialExclusion(c,new Set(['a']))).toBeTruthy();
  for (const patch of [{ttftP95Ms:6000},{ttftP95Ms:6601},{ttftMedianMs:6001},{unhealthy:true},
    {success:.98},{p95Seconds:181},{trialOnly:true},{provenSlots:0}])
    expect(trialExclusion({...c,...patch},new Set())).toBeTruthy();
});

function dispatch(controller:QualificationController,zdr:boolean,time:number) {
  const ticket:RecoveryTicket={};
  const key=controller.pick(model,zdr,new Set(['a']),time,ticket);
  if (key) ticket.reserve!()(time);
  return key;
}

test('latency recovery is capped across tiers, snapshot updates and settled evidence after restart',()=>{
  const {plan,stats}=fixture();
  const c={...candidate('a'),zdr:true,requests:133,success:1,p95Seconds:97,ttftP95Ms:4210,ttftMedianMs:750};
  plan.targets.push({...plan.targets[0],tier:'zdr'});
  stats.miners.push({...stats.miners[0],zdr:true});
  stats.demand.push({model,zdr:true,count:100});
  let controller=new QualificationController();
  const refresh=(time:number)=>controller.update(plan,[c],new Map(),stats,time,300,4000);
  const picks=(zdr:boolean,n:number,time=now)=>Array.from({length:n},()=>dispatch(controller,zdr,time)).filter(Boolean);
  refresh(now);
  expect(controller.lookup(c)?.estimated_hours_remaining).toBeNull();
  expect(picks(false,20)).toHaveLength(4);
  refresh(now+60000);
  expect(picks(true,100,now+60000)).toHaveLength(2);
  expect(controller.lookup(c)?.trial_exclusion).toContain('limit');
  refresh(now+120000);
  expect(picks(false,100,now+120000)).toHaveLength(0);
  refresh(now+3600000);
  expect(picks(false,100,now+3600000)).toHaveLength(4);
  controller=new QualificationController();
  stats.miners[0].completed=5;
  refresh(now);
  expect(picks(true,100)).toHaveLength(1);
});

test('completion recovery requires a clean recent sample and cannot award a seat',()=>{
  const c={...candidate('a'),requests:440,success:1,p95Seconds:274.44,recentCompletionP95:29.4,
    freshLoadPass:true,ttftP95Ms:660,ttftMedianMs:90};
  expect(trialExclusion(c,new Set())).toBeNull();
  expect(trialExclusion({...c,recentCompletionP95:180},new Set())).toBeNull();
  expect(qualification(c)).toContain('completion time');
  expect(c.p95Seconds).toBe(274.44);
  expect(trialExclusion(c,new Set(['a']))).toBeTruthy();
  for(const patch of [{recentCompletionP95:undefined},{recentCompletionP95:180.01},{recentCompletionP95:0},
    {recentCompletionP95:NaN},{p95Seconds:Infinity},{p95Seconds:180},{freshLoadPass:false},
    {unhealthy:true},{trialOnly:true},{ttftP95Ms:6001},{success:.98},{gpus:[]},{provenSlots:0}])
    expect(trialExclusion({...c,...patch},new Set())).toBeTruthy();
  const {plan,stats}=fixture(true);
  stats.demand[0].count=200; // Full group permits ten trial opportunities, recovery permits six.
  const controller=new QualificationController();
  controller.update(plan,[c],new Map(),stats,now,300);
  const picks=()=>Array.from({length:300},()=>dispatch(controller,false,now)).filter(Boolean);
  expect(picks()).toHaveLength(6);
  controller.update(plan,[{...c,p95Seconds:60,ttftP95Ms:6100}],new Map(),stats,now+1000,300);
  expect(picks()).toHaveLength(0);
});

test('unused recovery picks cost nothing and concurrent sends cannot overspend the last slot',()=>{
  const {plan,stats}=fixture();
  stats.demand[0].count=1000;
  const controller=new QualificationController();
  const c={...candidate('a'),requests:133,success:1,p95Seconds:97,ttftP95Ms:4210,ttftMedianMs:750};
  const refresh=()=>controller.update(plan,[c],new Map(),stats,now,300,4000);
  refresh();
  const pick=()=>{
    const ticket:RecoveryTicket={};
    for(let i=0;i<5;i++) controller.pick(model,false,new Set(['a']),now,ticket);
    return ticket;
  };
  for(let i=0;i<8;i++) expect(pick().reserve).toBeDefined();
  for(let i=0;i<5;i++) pick().reserve!()(now);
  const a=pick(),b=pick();
  const release=a.reserve!();
  refresh();
  expect(()=>b.reserve!()).toThrow('miner_busy');
  release(); release(now);
  const confirm=pick().reserve!();
  confirm(now); confirm(now);
  expect(controller.lookup(c)?.trial_exclusion).toContain('limit');
  expect(pick().reserve).toBeUndefined();
  refresh();
  expect(pick().reserve).toBeUndefined();
});

test('gap compares the weakest qualifying holder regardless of vacancy fill order',()=>{
  const roster=new PaidRostersV2(null as never,epoch-100,ms,()=>[],{livenessSeconds:300,barMs:6000},()=>now);
  const {plan}=fixture();
  plan.members=['weak','strong'].map(hotkey=>({...plan.members[0],hotkey}));
  roster.preview=plan;
  roster['candidates']=['weak','outside','strong'].map((key,i)=>({...candidate(key),requests:105,success:1,
    p95Seconds:15,ttftP95Ms:500,uptime7d:0.8+0.1*i,sshPassRate:1,gpuWorkRate:1}));
  expect(roster.lookup('outside').v2?.rank?.weakest_holder_gap).toBe('uptime 10 percentage points higher');
});
