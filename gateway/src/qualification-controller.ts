import {DS1214} from './deepseek1214';
import {DS_LAUNCH} from './deepseek-launch';
import {introductory, personOf, qualification, requestMinimum, V2, type V2Candidate, type V2Roster} from './emissions-v2';
import {QualificationScheduler, type TrialCandidate} from './qualification';
import type {QualificationEvidence} from './qualification-evidence';

export const SN132_TRIAL_EPOCH = 416036;
const laneKey = (model:string, zdr:boolean) => model + '|' + zdr;
const keyOf = (c:{hotkey:string; model:string}) => c.hotkey + '|' + c.model;
type Lane = {
  vacant:boolean; demand:number; delivered:number; candidates:TrialCandidate[];
  waiting:number; selected:number; blocked:number; concentrated:number;
};
type Progress = {
  qualification_rate_per_hour:number|null; estimated_hours_remaining:number|null;
  last_qualifying_request_at:string|null; trial_exclusion:string|null;
  waiting_operators:number; target_share:number;
};

const RECOVERY_LIMIT = 6;
const HOUR = 3_600_000;
const recoveryPause = 'Hourly latency recovery limit reached.';

// The relaxed bar is only for access to recovery trials. Roster selection
// still evaluates the original bar and the entire paid evidence window.
function latencyRecovery(c: V2Candidate, barMs: number) {
  if (c.trialOnly || c.ttftP95Ms === null) return false;
  if (c.p95Seconds > V2.completionBarSeconds) {
    // Test the recent sample against every normal gate. Never mutate the roster candidate.
    return Number.isFinite(c.p95Seconds) && !!c.freshLoadPass && c.recentCompletionP95 !== undefined &&
      !qualification({...c, p95Seconds: c.recentCompletionP95}, barMs);
  }
  return c.ttftP95Ms > barMs &&
    c.ttftMedianMs !== null && c.ttftMedianMs > 0 && c.ttftMedianMs <= barMs &&
    !qualification(c, barMs * 1.1);
}

export function trialExclusion(c:V2Candidate, seated:Set<string>, barMs:number = V2.ttftBarMs) {
  if (seated.has(c.hotkey)) return 'Already on the current roster.';
  if (c.model === DS1214 && c.awaitingPeer) return 'Waiting for the first independent DeepSeek load test to pass.';
  if (c.unhealthy) return 'Recent dispatch failures.';
  if (!((c.provenSlots > 0 || c.trialOnly) && c.ceilingUnits > 0)) return 'Waiting for a valid load test.';
  if (c.requests >= requestMinimum(c) && c.ttftP95Ms !== null && !latencyRecovery(c,barMs)) return 'Request and timing samples collected.';
  return null;
}

// Request-local handle. Picking a route does not reserve or spend an hourly slot.
export type RecoveryTicket = { reserve?: () => (confirmedAt?:number) => void };

export class QualificationController {
  private scheduler = new QualificationScheduler();
  private lanes = new Map<string,Lane>();
  private progress = new Map<string,Progress>();
  // Share confirmed sends and outstanding socket writes across both tiers and refreshes.
  private pendingWrites = new Map<string,number>();
  private recoveryStarts = new Map<string,number[]>();
  private recoveryRemaining = new Map<string,number>();
  observed = 0;
  roster?: V2Roster;

  update(plan:V2Roster, candidates:V2Candidate[], people:ReadonlyMap<string,string>, stats:QualificationEvidence,
         now:number, interval:number, barMs:number = V2.ttftBarMs) {
    const seated = new Set(plan.members.map(m=>m.hotkey));
    const keys = new Map(candidates.map(c=>[keyOf(c),c]));
    const lanes = new Map<string,Lane>(), progress = new Map<string,Progress>();
    for (const [key, times] of this.recoveryStarts) {
      const recent = times.filter(t=>t>now-HOUR);
      if (recent.length) this.recoveryStarts.set(key,recent);
      else this.recoveryStarts.delete(key);
    }
    const completed = new Map<string,number>();
    for (const r of stats.miners) completed.set(keyOf(r),(completed.get(keyOf(r)) ?? 0)+r.completed);
    const remaining = new Map<string,number>(), exclusions = new Map<string,string|null>();
    for (const c of candidates) {
      const key = keyOf(c);
      let reason = trialExclusion(c,seated,barMs);
      if (!reason && c.requests >= requestMinimum(c) && c.ttftP95Ms !== null) {
        const used = Math.max(completed.get(key) ?? 0,this.recoveryStarts.get(key)?.length ?? 0);
        remaining.set(key,RECOVERY_LIMIT-used);
        if (used>=RECOVERY_LIMIT) reason = recoveryPause;
      }
      exclusions.set(key,reason);
    }
    // Trial routing cannot depend on a seat that requires those trials.
    // Give verified candidates a lane without modifying the published roster.
    const lanesToCheck = [...plan.targets];
    if (candidates.some(c => c.model === DS1214) && !lanesToCheck.some(t => t.model === DS1214))
      lanesToCheck.push({model:DS1214, tier:'open', primary:DS_LAUNCH.primary, reserve:DS_LAUNCH.reserve, slots:DS_LAUNCH.slots,
        gpuUnits:DS_LAUNCH.gpuUnits, peak:0, p99:0});
    for (const t of lanesToCheck) {
      const zdr = t.tier === 'zdr', model = t.model;
      const members = plan.members.filter(m=>m.model===model && m.tier===t.tier);
      const vacant = introductory(t) ? members.length < t.primary + t.reserve :
        members.reduce((n,m)=>n+m.units,0) < (t.primary+t.reserve)*t.gpuUnits;
      const demand = stats.demand.find(d=>d.model===model && d.zdr===zdr)?.count ?? 0;
      const rows = stats.miners.filter(r=>r.model===model && r.zdr===zdr && !seated.has(r.hotkey));
      const operators = new Map<string,{count:number; buckets:Set<number>}>();
      const lane:Lane = {vacant,demand,delivered:0,candidates:[],waiting:0,selected:0,blocked:0,concentrated:0};
      for (const r of rows) {
        lane.delivered += r.completed;
        const c = keys.get(keyOf(r));
        const op = c ? personOf(c) : r.owner && (people.get(r.owner) ?? r.owner);
        if (!op) continue;
        const group = operators.get(op) ?? {count:0,buckets:new Set<number>()};
        group.count += r.completed;
        for (const b of r.onlineBuckets) group.buckets.add(b);
        operators.set(op,group);
      }
      for (const r of rows) {
        const c = keys.get(keyOf(r));
        if (!c || (zdr && !c.zdr) || exclusions.get(keyOf(c)) || !r.onlineSeconds) continue;
        const operator = personOf(c), group = operators.get(operator);
        if (!group) continue;
        lane.candidates.push({hotkey:c.hotkey,operator,completed:r.completed,onlineSeconds:r.onlineSeconds,
          operatorCompleted:group.count,operatorOnlineSeconds:Math.min(3600,group.buckets.size*interval)});
        // Monitor only. No customer identifiers leave SQL, no effect on eligibility.
        if (c.concentrated) lane.concentrated++;
      }
      lane.waiting = new Set(lane.candidates.map(x=>x.operator)).size;
      lanes.set(laneKey(model,zdr),lane);
    }
    for (const c of candidates) {
      const key = keyOf(c), rows = stats.miners.filter(r=>keyOf(r)===key);
      const seconds = Math.max(0,...rows.map(r=>r.dayOnlineSeconds));
      const rate = seconds ? (c.dayCompleted??0)*3600/seconds : null;
      const lane = lanes.get(laneKey(c.model,false));
      if (!lane) continue;
      const eligible = [lane, c.zdr && lanes.get(laneKey(c.model,true))].filter((x):x is Lane=>!!x);
      progress.set(key,{qualification_rate_per_hour:rate,estimated_hours_remaining:rate && !remaining.has(key) ? Math.max(0,requestMinimum(c)-c.requests)/rate : null,
        last_qualifying_request_at:c.lastCompletedAt ?? null,
        trial_exclusion:exclusions.get(key) ?? (!eligible.some(l=>l.candidates.some(x=>x.hotkey===c.hotkey)) ?
          'Awaiting a recent liveness sample.' : !eligible.some(l=>l.demand) ? 'No qualifying demand in the last hour.' : null),
        waiting_operators:lane.waiting,target_share:lane.waiting ? (lane.vacant ? .10 : .05) : 0});
    }
    for (const [key,l] of lanes) {
      const old = this.lanes.get(key);
      console.info(JSON.stringify({event:'qualification_window',key,demand:l.demand,unseated_completed:l.delivered,
        waiting:l.waiting,vacant:l.vacant,concentrated_observe_only:l.concentrated,picks_since_refresh:old?.selected??0,
        no_available_since_refresh:old?.blocked??0}));
    }
    this.recoveryRemaining=remaining;
    this.scheduler.resetPending();
    this.lanes=lanes; this.progress=progress; this.observed=now; this.roster=plan;
  }

  fresh(now:number, plan?:V2Roster) {
    return !!plan && plan.preparedAt===this.roster?.preparedAt && now-this.observed<=180_000;
  }
  lookup(c:V2Candidate) { return this.progress.get(keyOf(c)); }
  pick(model:string,zdr:boolean,available:Set<string>,now:number,ticket?:RecoveryTicket) {
    const l = this.lanes.get(laneKey(model,zdr));
    if (!l) return;
    const candidates = l.candidates.filter(c=>{
      const key=c.hotkey+'|'+model;
      return available.has(c.hotkey) && (this.recoveryRemaining.get(key) ?? 1)>(this.pendingWrites.get(key) ?? 0);
    });
    if (!candidates.length) { l.blocked++; return; }
    const result = this.scheduler.pick(model,zdr,l.vacant,candidates,l.demand,l.delivered,now);
    if (result) {
      l.selected++;
      const key = result+'|'+model, remaining = this.recoveryRemaining.get(key);
      if (remaining !== undefined && ticket) {
        ticket.reserve=()=>{
          // Concurrent picks may have selected the same final slot. Recheck immediately before send.
          const pending=this.pendingWrites.get(key) ?? 0;
          if ((this.recoveryRemaining.get(key) ?? 0)<=pending) throw new Error('miner_busy');
          this.pendingWrites.set(key,pending+1);
          let settled=false;
          return (confirmedAt?:number)=>{
            if (settled) return;
            settled=true;
            const left=this.pendingWrites.get(key)!-1;
            if (left) this.pendingWrites.set(key,left); else this.pendingWrites.delete(key);
            if (confirmedAt===undefined) return;
            this.recoveryStarts.set(key,[...(this.recoveryStarts.get(key) ?? []),confirmedAt]);
            const remaining=this.recoveryRemaining.get(key);
            if (remaining===undefined) return;
            this.recoveryRemaining.set(key,Math.max(0,remaining-1));
            const progress=this.progress.get(key);
            if (progress && remaining===1) progress.trial_exclusion=recoveryPause;
          };
        };
      }
    }
    return result;
  }
}
