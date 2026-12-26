import type { SQL } from 'bun';
import { validateV2, type V2Member, type V2Roster } from './emissions-v2';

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
  live:(m:V2Member,registered:Date,locked:number)=>boolean, now=Date.now()) {
  const count=Math.ceil(DAY/ms);
  const term=from+(Math.floor((epoch-from)/count)+1)*count;
  const start=epoch*ms;
  if(active.epoch!==epoch || now >= term*ms || now < start+ms || now>=start+2*ms || term*ms-start>DAY)
    return;
  const [row]=await sql`SELECT plan,published_at FROM subnet_paid_rosters
    WHERE epoch=${term} AND published_at<=${new Date(start)}`;
  if(!row || row.plan.epoch!==term) return;
  const next=validateV2(row.plan);
  // Use only signed awards, never preview state. Public summaries carry
  // hotkeys only. Resolve private identity and device links from the locked plan.
  const previous:{target:bigint;m:V2Member}[]=await sql`WITH awards AS (
    SELECT DISTINCT (p->>'term')::bigint AS target, jsonb_array_elements_text(p->'hotkeys') AS h
    FROM (SELECT payload::jsonb->'rewards'->'seat_protection' p FROM subnet_epochs
      WHERE epoch>=${epoch-7*count+1} AND epoch<${epoch}) s WHERE p IS NOT NULL
  ) SELECT target,h,m FROM awards LEFT JOIN subnet_paid_rosters r ON r.epoch=target
    LEFT JOIN LATERAL jsonb_array_elements(r.plan->'members') m ON m->>'hotkey'=h`;
  if(previous.some(r=>!r.m)) return;
  const hosts:{hotkey:string;registered_at:Date}[]=await sql`SELECT hotkey,registered_at FROM subnet_hardware_hosts WHERE registered_at<=${row.published_at}
    AND hotkey IN (SELECT jsonb_array_elements_text(${JSON.stringify(next.members.map(m=>m.hotkey))}::text::jsonb))`;
  const stable=new Map(hosts.map(r=>[r.hotkey,r.registered_at]));
  const keys=incoming(active,next,previous.map(r=>({term:Number(r.target),seat:r.m})),
    m=>stable.has(m.hotkey) && live(m,stable.get(m.hotkey)!,new Date(row.published_at).getTime()));
  return {term,keys};
}
