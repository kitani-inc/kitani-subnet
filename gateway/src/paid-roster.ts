import { rosterReviewIds } from './spot-vesting';
import type { SQL } from 'bun';
import { isBlockedMiner } from './miner-bans';

const DAY_MS = 86_400_000;
export const ROSTER_POLICY = 'demand-roster-v1';
export const ROSTER_TARGETS = [
  {model:'qwen/qwen4-35b-a3b',primary:8,reserve:2,slots:4,gpuUnits:1,p99:24,peak:30},
  {model:'qwen/qwen4-35b-a3b-uncensored',primary:8,reserve:2,slots:4,gpuUnits:1,p99:24,peak:29},
  {model:'qwen/qwen4-35b-a3b-abliterated',primary:4,reserve:1,slots:4,gpuUnits:1,p99:11,peak:16},
  {model:'qwen/qwen3.8-27b-uncensored',primary:3,reserve:1,slots:4,gpuUnits:1,p99:9,peak:13},
  {model:'z-ai/glm-5.3-flash-uncensored',primary:4,reserve:1,slots:8,gpuUnits:4,p99:18,peak:32},
] as const;
export type RosterCandidate = {hotkey:string;owner:string;model:string;gpus:string[];observedSlots:number;requests:number;success:number;p95Seconds:number;serviceMs?:number|null;unhealthy?:boolean};
export type RosterMember = {hotkey:string;owner:string;model:string;role:'primary'|'reserve';slots:number;units:number;gpus:string[]};
export type PaidRoster = {policy:typeof ROSTER_POLICY;epoch:number;preparedAt:string;totalUnits:number;filledUnits:number;members:RosterMember[];
  models:{model:string;primary:number;reserve:number;referenceSlots:number;gpuUnits:number;filledPrimary:number;filledReserve:number;primarySlots:number;reserveSlots:number;p99:number;peak:number}[]};

/** A physical GPU and hotkey earn one position, even if they advertise several models.
 * Coldkey diversity is preferred, but distinct verified GPUs owned by one operator remain eligible.
 * Unfilled or partially demonstrated positions keep their budget unearned, never a windfall. */
export function planRoster(epoch:number,candidates:readonly RosterCandidate[],now=Date.now()):PaidRoster {
  if (!Number.isSafeInteger(epoch)||epoch<=0) throw Error('invalid_roster_epoch');
  const members:RosterMember[]=[],usedKeys=new Set<string>(),usedGpus=new Set<string>();
  const valid=candidates.filter(c=>c.hotkey&&c.owner&&c.gpus.length&&new Set(c.gpus).size===c.gpus.length&&
    !c.unhealthy&&c.requests>=100&&Number.isFinite(c.success)&&c.success>=.99&&c.success<=1&&
    Number.isFinite(c.p95Seconds)&&c.p95Seconds>0&&c.p95Seconds<=180&&Number.isSafeInteger(c.observedSlots)&&c.observedSlots>=1);
  const targets=[...ROSTER_TARGETS].sort((a,b)=>valid.filter(c=>c.model===a.model).length-valid.filter(c=>c.model===b.model).length||a.model.localeCompare(b.model));
  for(const t of targets) {
    const owners=new Map<string,number>();
    for(let i=0;i<t.primary+t.reserve;i++) {
      const options=valid.filter(c=>c.model===t.model&&!usedKeys.has(c.hotkey)&&!c.gpus.some(g=>usedGpus.has(g)))
        .sort((a,b)=>(owners.get(a.owner)??0)-(owners.get(b.owner)??0)||Math.min(t.slots,b.observedSlots)-Math.min(t.slots,a.observedSlots)||(a.serviceMs??Infinity)-(b.serviceMs??Infinity)||a.hotkey.localeCompare(b.hotkey));
      const c=options[0];if(!c)break;
      const slots=Math.min(t.slots,c.observedSlots);
      // A 4-GPU GLM position cannot mint extra GPU units by claiming more than its planning allowance.
      const units=Math.min(t.gpuUnits,c.gpus.length)*slots/t.slots;
      members.push({hotkey:c.hotkey,owner:c.owner,model:t.model,role:i<t.primary?'primary':'reserve',slots,units,gpus:c.gpus});
      usedKeys.add(c.hotkey);c.gpus.forEach(g=>usedGpus.add(g));owners.set(c.owner,(owners.get(c.owner)??0)+1);
    }
  }
  return {policy:ROSTER_POLICY,epoch,preparedAt:new Date(now).toISOString(),totalUnits:ROSTER_TARGETS.reduce((n,t)=>n+(t.primary+t.reserve)*t.gpuUnits,0),
    filledUnits:members.reduce((n,m)=>n+m.units,0),members,models:ROSTER_TARGETS.map(t=>{
      const primary=members.filter(m=>m.model===t.model&&m.role==='primary'),reserve=members.filter(m=>m.model===t.model&&m.role==='reserve');
      return {model:t.model,primary:t.primary,reserve:t.reserve,referenceSlots:t.slots,gpuUnits:t.gpuUnits,filledPrimary:primary.length,filledReserve:reserve.length,
        primarySlots:primary.reduce((n,m)=>n+m.slots,0),reserveSlots:reserve.reduce((n,m)=>n+m.slots,0),p99:t.p99,peak:t.peak};
    })};
}

export function rosterCapacity(plan:PaidRoster,stats:Record<string,{uptime:number;gated:boolean}>,owners:ReadonlyMap<string,string>) {
  if(plan.policy!==ROSTER_POLICY||plan.totalUnits!==49||!Number.isSafeInteger(plan.epoch)||plan.epoch<=0)throw Error('invalid_paid_roster');
  const scores=new Map<string,number>();let filled=0;
  const keys=new Set<string>(),gpus=new Set<string>();
  for(const m of plan.members) {
    const t=ROSTER_TARGETS.find(t=>t.model===m.model);
    if(!t||!m.hotkey||!m.owner||!['primary','reserve'].includes(m.role)||!m.gpus.length||new Set(m.gpus).size!==m.gpus.length||keys.has(m.hotkey)||m.gpus.some(g=>!g||gpus.has(g))||!Number.isSafeInteger(m.slots)||m.slots<1||m.slots>t.slots||
      !Number.isFinite(m.units)||m.units<=0||m.units!==Math.min(t.gpuUnits,m.gpus.length)*m.slots/t.slots)throw Error('invalid_paid_roster_member');
    keys.add(m.hotkey);m.gpus.forEach(g=>gpus.add(g));filled+=m.units;
    const s=stats[m.hotkey];
    if(s&&!s.gated&&owners.get(m.hotkey)===m.owner&&s.uptime>0&&s.uptime<=1)scores.set(m.hotkey,Math.floor(m.units*1e6*s.uptime));
  }
  for(const t of ROSTER_TARGETS)if(plan.members.filter(m=>m.model===t.model&&m.role==='primary').length>t.primary||plan.members.filter(m=>m.model===t.model&&m.role==='reserve').length>t.reserve)throw Error('roster_over_target');
  if(filled>plan.totalUnits||filled!==plan.filledUnits)throw Error('roster_over_budget');
  return {scores,scale:plan.totalUnits*1e6};
}

/** Readiness is derived from the frozen members, never a mutable admin flag.
 * Until EVERY model has its primary and reserve coverage, preserve the previous payout policy.
 * This is an earliest start epoch, not a cutoff that penalizes miners for an unfilled roster. */
export function rosterReadiness(plan:PaidRoster) {
  rosterCapacity(plan,{},new Map());
  const blockers:string[]=[];
  for(const t of ROSTER_TARGETS) {
    const primary=plan.members.filter(m=>m.model===t.model&&m.role==='primary');
    const reserve=plan.members.filter(m=>m.model===t.model&&m.role==='reserve');
    if(primary.length<t.primary||reserve.length<t.reserve)blockers.push(`${t.model}:unfilled_positions`);
    if(primary.reduce((n,m)=>n+m.slots,0)<Math.ceil(t.p99*1.25))blockers.push(`${t.model}:insufficient_demonstrated_slots`);
    if(new Set([...primary,...reserve].map(m=>m.owner)).size<2)blockers.push(`${t.model}:insufficient_operator_diversity`);
  }
  if(plan.filledUnits<plan.totalUnits*.8)blockers.push('insufficient_demonstrated_gpu_units');
  return {ready:blockers.length===0,blockers};
}

export function publicRoster(plan:PaidRoster) {
  return {...plan,...rosterReadiness(plan),members:plan.members.map(({gpus,owner,...m})=>m)};
}

export async function readRoster(sql:SQL,epoch:number,epochMs:number):Promise<PaidRoster|undefined> {
  const [row]=await sql`SELECT plan FROM subnet_paid_rosters WHERE epoch=${epoch} AND published_at<${new Date(epoch*epochMs)}`;
  if(!row)return undefined;
  const plan=row.plan as PaidRoster;
  // v2 snapshots (demand-roster-v2) are read by roster-v2.ts; the v1 policy never reinterprets them.
  if((plan as {policy?:string}).policy!==ROSTER_POLICY)return undefined;
  if(plan.epoch!==epoch)throw Error('invalid_paid_roster_epoch');
  rosterCapacity(plan,{},new Map());
  return plan;
}

/** No prompt, response, key, IP or email is read. Historical observations are metadata only.
 * Paid customer jobs linked to a registered or recently observed miner wallet are excluded from qualification evidence. */
type Progress = Map<string,string>;
export async function rosterCandidates(sql:SQL,live:readonly {hotkey:string;owner:string;models:readonly string[]}[],now=Date.now(),progress:Progress=new Map()):Promise<RosterCandidate[]> {
  if(!live.length)return [];
  const keys=live.filter(m=>!isBlockedMiner(m.hotkey,m.owner)).map(m=>m.hotkey);
  for (const key of keys) progress.set(key,'Check your latest liveness observation, SSH hardware result and verification in the provider portal.');
  // Include offline and historical miners: disconnecting must not make self-funded jobs qualify.
  const past=await sql`SELECT DISTINCT substring(detail from 'readiness_v1=([1-9A-HJ-NP-Za-km-z]{48}),') owner,hotkey FROM subnet_checks WHERE kind='liveness' AND created_at>=${new Date(now-30*86400000)}`;
  const registered=await sql`SELECT coldkey FROM subnet_zdr_coldkeys`;
  const wallets=[...new Set([...live.flatMap(m=>[m.hotkey,m.owner]),...past.flatMap((m:any)=>[m.hotkey,m.owner].filter(Boolean)),...registered.map((m:any)=>m.coldkey)])];
  const reviewed=await rosterReviewIds(sql,now);
  const rows=await sql`WITH candidates AS (
    SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb) hotkey
  ), l AS (
    SELECT DISTINCT ON(hotkey) hotkey,capacity_identity_eligible FROM subnet_checks
    WHERE kind='liveness' AND ok AND created_at>=${new Date(now-15*60_000)} ORDER BY hotkey,created_at DESC
  ), h AS (SELECT DISTINCT ON(hotkey) hotkey,ok,checked_at,gpus FROM subnet_hardware_results WHERE mode='active' ORDER BY hotkey,checked_at DESC)
  SELECT k.hotkey,h.gpus,r.registered_at,h.ok,h.checked_at,l.hotkey IS NOT NULL AS live,l.capacity_identity_eligible,
    EXISTS(SELECT 1 FROM subnet_checks c WHERE c.hotkey=k.hotkey AND NOT c.ok AND c.kind NOT IN('liveness','admission')
      AND coalesce(c.detail,'') NOT LIKE 'admission:%' AND c.created_at>=${new Date(now-86400000)}
      AND c.id NOT IN (SELECT value::bigint FROM jsonb_array_elements_text(${reviewed}::text::jsonb))
      AND NOT EXISTS (SELECT 1 FROM subnet_verifier_reviews r WHERE r.check_id=c.id AND c.kind='verifier' AND c.detail='disagreed_with_majority')) AS recent_failure
  FROM candidates k LEFT JOIN l USING(hotkey) LEFT JOIN h USING(hotkey) LEFT JOIN subnet_hardware_hosts r USING(hotkey)`;
  const out:RosterCandidate[]=[];
  for(const row of rows) {
    const miner=live.find(m=>m.hotkey===row.hotkey);if(!miner||isBlockedMiner(miner.hotkey,miner.owner))continue;
    const reason = !row.registered_at ? 'Register your SSH hardware check.' :
      !row.ok || new Date(row.checked_at).getTime()<Math.max(now-DAY_MS,new Date(row.registered_at).getTime()) ? 'A fresh passing SSH check is required for your current registration.' :
      !row.live ? 'Waiting for a successful liveness check.' :
      !row.capacity_identity_eligible ? 'Check operator verification and the signed agreement in the provider portal.' :
      row.recent_failure ? 'Review the failed verification in the last 24 hours.' : undefined;
    if(reason){progress.set(miner.hotkey,reason);continue;}
    const gpus=(Array.isArray(row.gpus)?row.gpus:[]).map((g:any)=>String(g.uuid));if(!gpus.length)continue;
    const [claims]=await sql`SELECT count(*)::int AS n FROM subnet_gpu_claims WHERE hotkey=${miner.hotkey} AND uuid IN(SELECT jsonb_array_elements_text(${JSON.stringify(gpus)}::text::jsonb)) AND last_seen>=${new Date(now-86400000)}`;
    if(claims.n!==gpus.length){progress.set(miner.hotkey,'Refresh your GPU claims and run the SSH check again.');continue;}
    const [identity]=await sql`SELECT 1 AS ok FROM subnet_zdr_coldkeys c WHERE c.coldkey=${miner.owner} AND c.status='verified' AND c.verified_at<=${new Date(now)} AND NOT public.kitani_coldkey_blocked(c.coldkey)
      AND EXISTS(SELECT 1 FROM subnet_signed_operator_agreements a WHERE a.coldkey=c.coldkey AND a.signed_at<=${new Date(now)})
      AND(c.verification_method='manual' OR(c.verification_method='sumsub' AND c.verification_source='sumsub:production' AND EXISTS(SELECT 1 FROM provider_sumsub_enrollments e WHERE e.coldkey=c.coldkey AND e.environment='production' AND e.status='approved')))`;
    if(!identity){progress.set(miner.hotkey,'Check your operator verification and signed agreement in the provider portal.');continue;}
    progress.set(miner.hotkey,'Eligible for qualification traffic.');
    const since=new Date(Math.max(now-86400000,new Date(row.registered_at).getTime()));
    const evidence=await sql`WITH j AS (
      SELECT s.model,j.status,coalesce(nullif(j.claimed_at,''),j.created_at)::timestamptz started,nullif(j.completed_at,'')::timestamptz ended
      FROM subnet_served s JOIN jobs j ON j.id=s.job_id JOIN api_keys k ON k.id=j.api_key_id
      WHERE s.hotkey=${miner.hotkey} AND s.created_at>=${since} AND j.charged_cost_usd>0
        AND EXISTS(SELECT 1 FROM subnet_funding_events f WHERE f.job_id=s.job_id GROUP BY f.job_id HAVING sum(f.delta)>0)
        AND NOT EXISTS(SELECT 1 FROM subnet_customer_wallets w WHERE w.user_id=k.user_id AND w.wallet IN(SELECT jsonb_array_elements_text(${JSON.stringify(wallets)}::text::jsonb)))
    ), stats AS (SELECT model,count(*)::int requests,count(*) FILTER(WHERE status='completed')::float/count(*) success,
      percentile_cont(.95) WITHIN GROUP(ORDER BY extract(epoch FROM ended-started)) p95 FROM j GROUP BY model),
    ev AS(SELECT model,started at,1 d FROM j WHERE ended>started AND status='completed' UNION ALL SELECT model,ended at,-1 d FROM j WHERE ended>started AND status='completed'),
    busy AS(SELECT model,at,sum(sum(d)) OVER(PARTITION BY model ORDER BY at) active FROM ev GROUP BY model,at),
    peaks AS(SELECT model,max(active)::int peak FROM busy GROUP BY model)
    SELECT stats.*,peaks.peak FROM stats JOIN peaks USING(model)`;
    for (const model of miner.models) {
      if (!ROSTER_TARGETS.some(t=>t.model===model)) continue;
      const e=evidence.find((row:{model:string})=>row.model===model);
      out.push({hotkey:miner.hotkey,owner:miner.owner,model,gpus, observedSlots:Number(e?.peak??0),
        requests:Number(e?.requests??0),success:Number(e?.success??0),p95Seconds:Number(e?.p95??0)});
    }
  }
  return out;
}

export class PaidRosters {
  current?:PaidRoster;preview?:PaidRoster;private running=false;private lastPreview=0;
  /** First epoch of the v2 roster: v1 publishes no term starting at or after it. */
  until=Infinity;
  constructor(private sql:SQL,readonly from:number,private epochMs:number,private live:()=>{hotkey:string;owner:string;models:readonly string[]}[],private now=Date.now) {
    if(!Number.isSafeInteger(from)||from<=0)throw Error('invalid_paid_roster_cutover');
  }
  private progress:Progress=new Map();
  private candidates:RosterCandidate[]=[];
  private frozen=false;
  private nextTerm?:PaidRoster;
  private picks=new Map<string,number>();
  private rotations=new Map<string,number>();
  quality?: (hotkey:string,model:string)=>{service_ms:number|null;deprioritized:boolean};
  // Each twentieth ordinary selection offers a verified newcomer an opportunity.
  // The caller supplies only healthy routes that satisfy this customer's restrictions.
  trial(model:string, free:[string,number][]) {
    if (!free.length || this.now()-this.lastPreview>600_000) return;
    const count=(this.picks.get(model)??0)+1;
    this.picks.set(model,count%20);
    if(count%20) return;
    const assigned=new Set(this.active()?.members.map(m=>m.hotkey));
    const available=new Set(free.map(([h])=>h));
    const byOwner=new Map<string,string[]>();
    for(const c of this.candidates) {
      if(c.model!==model || !available.has(c.hotkey) || assigned.has(c.hotkey) ||
        c.unhealthy || c.requests>=100) continue;
      const keys=byOwner.get(c.owner)??[];
      keys.push(c.hotkey);
      byOwner.set(c.owner,keys);
    }
    const owners=[...byOwner.keys()].sort();
    if(!owners.length)return;
    const i=this.rotations.get(model)??0;
    this.rotations.set(model,i+1);
    const keys=byOwner.get(owners[i%owners.length])!.sort();
    return keys[Math.floor(i/owners.length)%keys.length];
  }
  async refresh() {
    if(this.running)return;
    this.running=true;
    try {
      const now=this.now(), epoch=Math.floor(now/this.epochMs);
      const termLength=Math.ceil(DAY_MS/this.epochMs);
      if(this.current?.epoch!==epoch)this.current=await readRoster(this.sql,epoch,this.epochMs);
      if(now-this.lastPreview<300_000)return;
      const next=this.from+Math.max(0,Math.floor((epoch-this.from)/termLength)+1)*termLength;
      const target=next*this.epochMs-now<DAY_MS ? next+termLength : next;
      const progress:Progress=new Map();
      const candidates=await this.sql.begin(async tx=>{
        await tx`SET LOCAL statement_timeout='15s'`;
        return rosterCandidates(tx as unknown as SQL,this.live(),now,progress);
      });
      for(const c of candidates) {
        const quality=this.quality?.(c.hotkey,c.model);
        c.serviceMs=quality?.service_ms;
        c.unhealthy=quality?.deprioritized;
      }
      const preview=planRoster(target,candidates,now);
      // Publish every epoch of the same daily assignment atomically. A missed
      // notice window leaves that day on the previous reward calculation.
      if(target<this.until && target*this.epochMs-now<=DAY_MS+this.epochMs && !(await readRoster(this.sql,target,this.epochMs))) {
        await this.sql`INSERT INTO subnet_paid_rosters(epoch,published_at,plan)
          SELECT e,statement_timestamp(),jsonb_set(${JSON.stringify(preview)}::text::jsonb,'{epoch}',to_jsonb(e))
          FROM generate_series(${target}::bigint,${target+termLength-1}::bigint) e
          WHERE statement_timestamp()<=${new Date(target*this.epochMs-DAY_MS)}
          ON CONFLICT(epoch) DO NOTHING`;
      }
      this.nextTerm=await readRoster(this.sql,next,this.epochMs);
      this.preview=await readRoster(this.sql,target,this.epochMs)??preview;
      this.frozen=this.preview!==preview;
      this.candidates=candidates;
      this.progress=progress;
      this.lastPreview=now;
    } finally {this.running=false;}
  }
  lookup(hotkey:string) {
    const evidence=this.candidates.filter(c=>c.hotkey===hotkey).map(c=>({
      model:c.model,requests:c.requests,observedSlots:c.observedSlots,success:c.success,p95Seconds:c.p95Seconds,
      qualification:c.unhealthy?'Recent dispatch failures':c.requests<100?'Accumulating eligible requests':
        c.success<.99?'Completion below 99%':c.p95Seconds<=0||c.p95Seconds>180?'Completion timing outside target':
        c.observedSlots<1?'Awaiting concurrency evidence':'Qualified for selection'
    }));
    return {hotkey,checked_at:this.lastPreview||null,evidence,status:this.progress.get(hotkey)??'Check admission, miner version (0.2.5 or newer), and that the miner is online and serving.'};
  }
  active() {const epoch=Math.floor(this.now()/this.epochMs);return epoch>=this.from&&this.current?.epoch===epoch&&rosterReadiness(this.current).ready?this.current:undefined;}
  view() {return {notice_hours:24,term_hours:24,preview_frozen:this.frozen,upcoming:this.nextTerm?publicRoster(this.nextTerm):null,policy:ROSTER_POLICY,from_epoch:this.from,earliest_start:new Date(this.from*this.epochMs).toISOString(),activation:'Readiness-gated per epoch: all five models must have primary, reserve and demonstrated capacity coverage. Otherwise the previous allocation remains in force.',
    capacity_budget_percent:75,usage_budget_percent:25,usage_cash_multiplier:.7,evidence:'Completed, funded customer jobs after current GPU registration; observed concurrency is provisional, not a matched load benchmark.',
    no_guaranteed_income:true,overflow:'Non-roster miners remain eligible for overflow and genuine usage rewards, but receive no capacity retainer in an active roster epoch.',
    active:this.active()?publicRoster(this.active()!):null,preview:this.preview?publicRoster(this.preview):null};}
}


export type RoutedMember={hotkey:string;owner:string;model:string;role:'primary'|'reserve';slots:number;tier?:'zdr'|'open'};
/** The caller supplies the current ZDR approval set on every pick, including retries.
 * An empty set denies dispatch. A roster position never confers permission. */
export function rosterPreference(free:[string,number][],plan:{members:readonly RoutedMember[]}|undefined,model:string,active:(h:string)=>number,owner:(h:string)=>string|undefined,approved?:ReadonlySet<string>):[string,number][] {
  if (approved) free = free.filter(([h]) => approved.has(h));
  if (!plan) return free;
  // A selected GPU is committed to one model for the epoch, including its reserve role.
  const elsewhere=new Set(plan.members.filter(m=>m.model!==model&&owner(m.hotkey)===m.owner).map(m=>m.hotkey));
  free=free.filter(([h])=>!elsewhere.has(h));
  const members=plan.members.filter(m=>m.model===model&&owner(m.hotkey)===m.owner);
  const selected=new Map(members.map(m=>[m.hotkey,m]));
  // Open and ZDR traffic consume the same slots, even if a miner advertises more.
  const capped = (m:RoutedMember, n:number): [string,number][] => {
    const remaining = Math.min(n, m.slots - active(m.hotkey));
    return remaining > 0 ? [[m.hotkey, remaining]] : [];
  };
  const order:[RoutedMember['tier'],RoutedMember['role']][]=members.some(m=>m.tier)
    ? (approved?[['zdr','primary'],['zdr','reserve']]:[['open','primary'],['open','reserve'],['zdr','primary'],['zdr','reserve']])
    : [[undefined,'primary'],[undefined,'reserve']];
  for(const [tier,role] of order) {
    const preferred=free.flatMap(([h,n])=>{
      const m=selected.get(h);
      return m && m.role===role && m.tier===tier ? capped(m,n) : [];
    });
    if(preferred.length)return preferred;
  }
  // Approved Open members join ordinary overflow, without a second seat or slot budget.
  return free.flatMap(([h,n]):[string,number][]=>{
    const m=selected.get(h);
    if (!m) return [[h,n]];
    return approved && m.tier==='open' ? capped(m,n) : [];
  });
}
