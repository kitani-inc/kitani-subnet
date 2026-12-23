import {allocateV2, rosterScoresV2, sizeTargets} from '../src/emissions-v2';
import {personMap} from '../src/roster-v2';
import {capacityIdentitySamples} from '../src/reward-identity';
import {readinessShares} from '../src/reward-readiness';
import {countVersionSamples} from '../src/version-weights';
import {rollout} from '../src/rollout';

// Read-only counterfactual, held assignments and observed vesting eligibility.
// Reconcile signed weights before interpreting either scenario.
export async function replay(db) {
await db.begin(async sql=>{
await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
await sql`SET LOCAL statement_timeout='20s'`;
const [last]=await sql`select max(epoch) e from subnet_epochs`, end=+last.e, first=end-139, ms=4320000;
const people=await personMap(sql);
const byEpoch=rows=>new Map(Object.entries(Object.groupBy(rows,r=>+r.epoch)).map(([k,v])=>[+k,v]));
const vest=byEpoch(await sql`select epoch,hotkey,pending_micro_usd p,released_micro_usd r,forfeited_micro_usd f from subnet_capacity_vesting where epoch between ${first-1} and ${end}`);
const money=byEpoch(await sql`select epoch,hotkey,usage_value from subnet_reward_accounts where epoch between ${first} and ${end}`);
const tests=await sql`select hotkey,model,tested_at,units::float8 units from subnet_load_tests where conclusive and tested_at between ${new Date((first-140)*ms)} and ${new Date((end+1)*ms)} order by tested_at,id`;
const rows=await sql`select e.epoch,e.payload,r.plan from subnet_epochs e join subnet_paid_rosters r using(epoch) where e.epoch between ${first} and ${end} order by e.epoch`;
if(rows.length!==140)throw Error('incomplete week');
let avoided=0,protectedDelta=0, old=0,base=0,next=0,withheld=0,vac=0,delta=0,miss=0,changes=0,prior=0,policy,checks,eligible=0,poolSum=0,adjusted=0;
const affected=new Set(),total=new Map(),cuts={},versions=[1797669403,1797712021,1797871252].map((t,i)=>({at:t*1000,version:'0.2.'+(6+i)}));
const balances=[new Map(),new Map()];
for(const row of rows){
const epoch=+row.epoch,p=JSON.parse(row.payload),r=p.rewards,owner=p.version_policy.burn_hotkey,plan=row.plan;
if((epoch-first)%10===0)checks=byEpoch(await sql`select epoch,kind,hotkey,ok,detail,capacity_identity_eligible from subnet_checks where kind='liveness' and epoch between ${epoch} and ${epoch+9}`);
const probes=checks.get(epoch), proof=new Map();
for(const t of tests)if(+t.tested_at<(epoch+1)*ms&&+t.tested_at>=(epoch+1-140)*ms)proof.set(t.hotkey+'|'+t.model,t);
const {owners}=readinessShares(probes,p.stats,owner,people);
const {scores,scale}=rosterScoresV2(plan,p.stats,owners,proof);
const id=capacityIdentitySamples(probes,true),identity=new Map(plan.members.filter(m=>m.tier==='zdr').map(m=>[m.hotkey,id.get(m.hotkey)??{eligible:0,total:1}]));
const pending=new Map((vest.get(epoch-1)??[]).map(v=>[v.hotkey,BigInt(v.p)]));
const now=new Map((vest.get(epoch)??[]).map(v=>[v.hotkey,v]));
const streak=h=>{const v=now.get(h);return v&&+v.f||!p.stats[h]||p.stats[h].gated||p.stats[h].uptime<.85?0:v&&+v.p&&!+v.r?1:60};
const inputs=(money.get(epoch)??[]).map(m=>({hotkey:m.hotkey,cash:(BigInt(m.usage_value)*10n+6n)/7n,debit:0n}));
const opts={pool:BigInt(r.pool_micro_usd),epoch,owner,scale,scores,identity,inputs,pending,streak,vestEpochs:60,samples:countVersionSamples(probes)};
const actual=allocateV2(opts);
const got=new Map(actual.weights.map(w=>[w.hotkey,Math.round(w.weight*r.pool_micro_usd)]));
for(const w of p.weights)got.set(w.hotkey,(got.get(w.hotkey)??0)-Math.round(w.weight*r.pool_micro_usd));
const err=[...got.values()].reduce((s,n)=>s+Math.abs(n),0)/2;
if(err){miss++;delta+=err;if(miss<=3)console.log({epoch,err,creddiff:Number(actual.credit)-r.capacity_credit_micro_usd,vestdiff:Number(actual.vested)-r.capacity_vested_micro_usd,releasediff:Number(actual.released)-r.capacity_released_micro_usd})}
const release=versions.filter(x=>x.at<=epoch*ms).at(-1);
policy=release?rollout(probes,p.stats,people,epoch*ms,release,0,prior):undefined;
prior=policy?.active??0;
cuts[policy?.cut??0]=(cuts[policy?.cut??0]??0)+1;
const sim={...opts,epoch:Math.max(epoch,416198)};
if(policy?.cut)for(const [key,c] of countVersionSamples(probes,policy))if(c.outdated)affected.add(key);
const states=balances.map((b,i)=>{
const a=allocateV2({...sim,pending:epoch===first?pending:b,...(i?{vacancyScale:(plan.totalUnits-plan.filledUnits)*1e6,samples:countVersionSamples(probes,policy)}:{})});
balances[i]=new Map(a.accounts.filter(x=>x.pending).map(x=>[x.hotkey,x.pending]));
for(const x of a.accounts){let v=total.get(x.hotkey)??[0,0];v[i]+=Number(x.base+x.usage);total.set(x.hotkey,v)}
return a;
});
const [a,b]=states;
protectedDelta+=Math.abs(Number(a.released-b.released));old+=r.burn_micro_usd;poolSum+=r.pool_micro_usd;base+=Number(a.burned);next+=Number(b.burned);vac+=Number(b.vacancyBurn);withheld+=Number(b.withheld);
if(plan.totalUnits>plan.filledUnits)eligible++;
if(epoch===first||epoch%20===14){
const priorPlan=rows.find(x=>+x.epoch===epoch-1)?.plan;
if(priorPlan){
const shifted=priorPlan.targets.map(t=>({...t,shrink:t.shrink?{...t.shrink,effectiveEpoch:t.shrink.effectiveEpoch+10000}:undefined}));
const targets=sizeTargets(plan.targets,shifted,epoch+10000,ms);
const oldTargets=sizeTargets(plan.targets,priorPlan.targets,epoch,ms);
avoided+=oldTargets.reduce((n,t,i)=>n+(t.reserve-targets[i].reserve)*t.gpuUnits,0);
for(const t of targets){
const prev=priorPlan.targets.find(u=>u.model===t.model&&u.tier===t.tier);
if(t.peak<.30*(prev.primary+prev.reserve)*t.slots&&t.reserve>1)adjusted++;
if(t.reserveNotice)changes++;
}
}
}
}
if(miss)throw Error('Signed payout mismatch. Do not use this simulation.');
const current=[...total.entries()].filter(([key,[a]])=>!affected.has(key)&&a>0).map(([key,[a,b]])=>100*(a-b)/a).sort((a,b)=>a-b);
console.log('current losses >5%', [...total].filter(([k,[a,b]])=>!affected.has(k)&&a>0&&100*(a-b)>5*a).map(([k,v])=>v));
const values=[...total.values()].filter(v=>v[0]>0),loss=values.map(([a,b])=>100*(a-b)/a).sort((a,b)=>a-b);
console.log(JSON.stringify({avoided,currentN:current.length,currentMax:current.at(-1),currentAbove5:current.filter(n=>n>5).length,currentMedian:current[Math.floor(current.length/2)],protectedDelta,first,end,poolSum,old,base,next,vac,withheld,delta,miss,changes,adjusted,eligible,cuts,policy,earners:loss.length,median:loss[Math.floor(loss.length/2)],max:loss.at(-1),over5:loss.filter(v=>v>5).length,over10:loss.filter(v=>v>10).length,top:values.sort((a,b)=>(b[0]-b[1])-(a[0]-a[1])).slice(0,5)}));
});
}
