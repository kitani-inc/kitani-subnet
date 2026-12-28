import type { SQL } from 'bun';
import { memberCap, slotsFor, validateV2, type V2Member, type V2Roster } from './emissions-v2';

const DAY = 86_400_000;
export type SeatCheck = (seat: V2Member) => boolean;
type Prior = {term:number; seat:V2Member};
const identities = (m:V2Member) => [m.hotkey,m.owner,m.person,...m.gpus].map(k=>k.toLowerCase());

// Only one seat per operator/device. An award pins that choice through
// the term. A new hotkey or a second tier cannot start another window.
export function incoming(active:V2Roster, next:V2Roster, prior:Prior[], ready:SeatCheck) {
  const blocked=new Set(active.members.flatMap(m=>[m.hotkey,...m.gpus].map(k=>k.toLowerCase())));
  const pinned=new Set<string>();
  for(const {term,seat} of prior) {
    if(term===next.epoch) pinned.add(seat.hotkey);
    else for(const id of identities(seat)) blocked.add(id);
  }
  const selected:string[]=[];
  const ordered=[...next.members].sort((a,b)=>Number(pinned.has(b.hotkey))-Number(pinned.has(a.hotkey))
    || a.rank-b.rank || (a.hotkey<b.hotkey?-1:1));
  for(const m of ordered) {
    const ids=identities(m);
    if(!m.owner || !m.person || !m.gpus.length || ids.some(id=>blocked.has(id))) continue;
    const ok=ready(m);
    if(ok || pinned.has(m.hotkey)) for(const id of ids) blocked.add(id);
    if(ok) selected.push(m.hotkey);
  }
  return selected;
}

export async function lockedSeats(sql:SQL, active:V2Roster, epoch:number, ms:number, from:number,
  live:(m:V2Member,registered:Date,locked:number)=>boolean, now=Date.now(), mode:'protection'|'live'|'settle'='protection') {
  const count=Math.ceil(DAY/ms);
  const term=from+(Math.floor((epoch-from)/count)+1)*count;
  const start=epoch*ms;
  if(active.epoch!==epoch || (mode==='protection' && now>=term*ms) ||
    (mode==='live' ? now<start || now>=start+ms : now<start+ms || now>=start+2*ms) || term*ms-start>DAY)
    return;
  const [row]=await sql`SELECT plan,published_at FROM subnet_paid_rosters
    WHERE epoch=${term} AND published_at<=${new Date(start)}`;
  if(!row || row.plan.epoch!==term) return;
  const next=validateV2(row.plan);
  // Use only signed awards, never preview state. Public summaries carry
  // hotkeys only. Resolve private identity and device links from the locked plan.
  const previous:{target:bigint;m:V2Member}[]=await sql`WITH awards AS (
    SELECT DISTINCT (p->>'term')::bigint AS target, jsonb_array_elements_text(p->'hotkeys') AS h
    FROM (SELECT payload::jsonb->'rewards' rewards FROM subnet_epochs
      WHERE epoch>=${epoch-7*count+1} AND epoch<${epoch}) s
      CROSS JOIN LATERAL (VALUES (rewards->'seat_protection'),(rewards->'vacancy_fill')) AS a(p)
      WHERE p IS NOT NULL
  ) SELECT target,h,m FROM awards LEFT JOIN subnet_paid_rosters r ON r.epoch=target
    LEFT JOIN LATERAL jsonb_array_elements(r.plan->'members') m ON m->>'hotkey'=h`;
  if(previous.some(r=>!r.m)) return;
  const hosts:{hotkey:string;registered_at:Date}[]=await sql`SELECT hotkey,registered_at FROM subnet_hardware_hosts WHERE registered_at<=${row.published_at}
    AND hotkey IN (SELECT jsonb_array_elements_text(${JSON.stringify(next.members.map(m=>m.hotkey))}::text::jsonb))`;
  const stable=new Map(hosts.map(r=>[r.hotkey,r.registered_at]));
  const keys=incoming(active,next,previous.map(r=>({term:Number(r.target),seat:r.m})),
    m=>stable.has(m.hotkey) && live(m,stable.get(m.hotkey)!,new Date(row.published_at).getTime()));
  return {term,keys,next,stable,protect:now<term*ms};
}

// A vacancy is a gap in the published target. Lost uptime, a failed
// load test or a withheld payout on an assigned seat cannot create one.
export type VacancySeat = V2Member & {temporary:true; until_epoch:number};
type Locked = NonNullable<Awaited<ReturnType<typeof lockedSeats>>>;

export async function reviewedVacancies(sql:SQL, active:V2Roster, locked:Locked,
  reviewed:ReadonlySet<string>, ms:number):Promise<VacancySeat[]> {
  const {term,next,keys,stable}=locked;
  const first=term-Math.ceil(DAY/ms), prep=Date.parse(active.preparedAt);
  if(!reviewed.size || !keys.length || active.filledUnits>=active.totalUnits ||
    !Number.isFinite(prep) || prep>=first*ms || active.epoch<first || active.epoch>=term) return [];
  const [row]=await sql`SELECT plan FROM subnet_paid_rosters
    WHERE epoch=${first-1} AND published_at<${new Date((first-1)*ms)}`;
  if(!row || row.plan.epoch!==first-1) return [];
  const previous=validateV2(row.plan);
  // Require the exact failures that could have blocked this publication.
  // Never infer an overturned check from a later pass or a restored streak.
  const failures:{id:string;hotkey:string;model:string|null;kind:string;detail:string|null;early:boolean|null}[]=await sql`
    SELECT c.id::text,c.hotkey,c.model,c.kind,c.detail,r.reviewed_at<=${new Date(prep)} early
    FROM subnet_checks c LEFT JOIN subnet_verifier_reviews r ON r.check_id=c.id
    WHERE c.created_at>=${new Date(prep-DAY)} AND c.created_at<=${new Date(prep)}
      AND NOT c.ok AND c.kind NOT IN ('liveness','admission') AND coalesce(c.detail,'') NOT LIKE 'admission:%'
      AND c.hotkey IN (SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb))`;
  // incoming() already excludes active hotkeys and devices across all
  // models, and pins a single temporary award across the operator's fleet.
  // A separate rig on a different model is an ordinary paid assignment.
  const busy=new Set(active.members.flatMap(m=>[m.hotkey,...m.gpus].map(id=>id.toLowerCase())));
  const seats:VacancySeat[]=[];
  let plan=active;
  for(const h of keys) {
    const m=next.members.find(x=>x.hotkey===h);
    const old=previous.members.find(x=>x.hotkey===h);
    if(!m || !old || old.owner!==m.owner || old.person!==m.person || old.model!==m.model || old.tier!==m.tier ||
      old.gpus.length!==m.gpus.length || !old.gpus.every(g=>m.gpus.includes(g)) ||
      !(Number(stable.get(h))<=prep) || identities(m).some(id=>busy.has(id))) continue;
    if(active.members.some(a=>a.model===m.model && (a.owner===m.owner || a.person===m.person))) continue;
    const failed=failures.filter(r=>r.hotkey===h);
    if(!failed.length || failed.some(r=>!reviewed.has(r.id) || r.early || (r.model && r.model!==m.model) ||
      (r.kind==='spot' && r.model!==m.model))) continue;
    // A confirmed retry is already a blocking incident. Only the legacy
    // single-miss code needs two separate records, as in roster-v2.
    const blocking=failed.some(r=>r.kind==='spot' || (r.kind==='verifier' &&
      (r.detail==='disagreed_with_majority' || (r.detail==='known_answer_confirmed' && r.model===m.model))));
    if(!blocking && failed.filter(r=>r.kind==='verifier' && r.detail==='known_answer_failed').length<2) continue;
    const t=active.targets.find(t=>t.model===m.model && t.tier===m.tier);
    if(!t) continue;
    const group=plan.members.filter(p=>p.model===m.model && p.tier===m.tier);
    const free=(t.primary+t.reserve)*t.gpuUnits-group.reduce((s,p)=>s+p.units,0);
    const units=Math.min(free,old.units,m.units,memberCap(t));
    if(!(units>0)) continue;
    const seat:VacancySeat={...m,units,slots:slotsFor(t,units),rank:group.length+1,
      role:t.launchStartedAt!==undefined && group.length<t.primary?'primary':'reserve',
      incumbent:false,temporary:true,until_epoch:term};
    // Never displace a member or invalidate a sole-provider/launch cap.
    try { plan=validateV2({...plan,members:[...plan.members,seat],filledUnits:plan.filledUnits+units}); }
    catch { continue; }
    seats.push(seat);
    identities(m).forEach(id=>busy.add(id));
  }
  return seats;
}
