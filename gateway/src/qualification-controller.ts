import {personOf, V2, type V2Candidate, type V2Roster} from './emissions-v2';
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

export function trialExclusion(c:V2Candidate, seated:Set<string>) {
  if (seated.has(c.hotkey)) return 'Already on the current roster.';
  if (c.unhealthy) return 'Recent dispatch failures.';
  if (!((c.provenSlots > 0 || c.trialOnly) && c.ceilingUnits > 0)) return 'Waiting for a valid load test.';
  if (c.requests >= V2.minRequests && c.ttftP95Ms !== null) return 'Request and timing samples collected.';
  return null;
}

export class QualificationController {
  private scheduler = new QualificationScheduler();
  private lanes = new Map<string,Lane>();
  private progress = new Map<string,Progress>();
  observed = 0;
  roster?: V2Roster;

  update(plan:V2Roster, candidates:V2Candidate[], people:ReadonlyMap<string,string>, stats:QualificationEvidence,
         now:number, interval:number) {
    const seated = new Set(plan.members.map(m=>m.hotkey));
    const keys = new Map(candidates.map(c=>[keyOf(c),c]));
    const lanes = new Map<string,Lane>(), progress = new Map<string,Progress>();
    for (const t of plan.targets) {
      const zdr = t.tier === 'zdr', model = t.model;
      const filled = plan.members.filter(m=>m.model===model && m.tier===t.tier).reduce((n,m)=>n+m.units,0);
      const vacant = filled < (t.primary+t.reserve)*t.gpuUnits;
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
        if (!c || (zdr && !c.zdr) || trialExclusion(c,seated) || !r.onlineSeconds) continue;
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
      progress.set(key,{qualification_rate_per_hour:rate,estimated_hours_remaining:rate ? Math.max(0,V2.minRequests-c.requests)/rate : null,
        last_qualifying_request_at:c.lastCompletedAt ?? null,
        trial_exclusion:trialExclusion(c,seated) ?? (!eligible.some(l=>l.candidates.some(x=>x.hotkey===c.hotkey)) ?
          'Awaiting a recent liveness sample.' : !eligible.some(l=>l.demand) ? 'No qualifying demand in the last hour.' : null),
        waiting_operators:lane.waiting,target_share:lane.waiting ? (lane.vacant ? .10 : .05) : 0});
    }
    for (const [key,l] of lanes) {
      const old = this.lanes.get(key);
      console.info(JSON.stringify({event:'qualification_window',key,demand:l.demand,unseated_completed:l.delivered,
        waiting:l.waiting,vacant:l.vacant,concentrated_observe_only:l.concentrated,picks_since_refresh:old?.selected??0,
        no_available_since_refresh:old?.blocked??0}));
    }
    this.scheduler.resetPending();
    this.lanes=lanes; this.progress=progress; this.observed=now; this.roster=plan;
  }

  fresh(now:number, plan?:V2Roster) {
    return !!plan && plan.preparedAt===this.roster?.preparedAt && now-this.observed<=180_000;
  }
  lookup(c:V2Candidate) { return this.progress.get(keyOf(c)); }
  pick(model:string,zdr:boolean,available:Set<string>,now:number) {
    const l = this.lanes.get(laneKey(model,zdr));
    if (!l) return;
    const candidates = l.candidates.filter(c=>available.has(c.hotkey));
    if (!candidates.length) { l.blocked++; return; }
    const result = this.scheduler.pick(model,zdr,l.vacant,candidates,l.demand,l.delivered,now);
    if (result) l.selected++;
    return result;
  }
}
