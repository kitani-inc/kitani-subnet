// Only promote a fully rolled-out bundle after checking its signature with
// kitani_miner.patches.verify_manifest. Never derive the target from miner claims.
export const STABLE = {version:'0.2.8', at:1797871252000};
export const POLICY_START = Date.parse('2026-12-23T16:48:00Z');
const DAY = 86_400_000;
type Sample = {kind:string;hotkey:string;ok:boolean;detail?:string|null};
type Stats = Record<string,{uptime:number;gated:boolean}>;
export function rollout(checks:readonly Sample[], stats:Stats, persons:ReadonlyMap<string,string>|undefined,
  start:number, release=STABLE, notice=POLICY_START, previousCount=0) {
  const votes = new Map<string,boolean>();
  const members = new Map<string,{owner:string; versions:Set<string>; ok:number}>();
  for(const c of checks){
    if(c.kind!=='liveness'||!c.ok) continue;
    const m=/^miner_version=([^;]+);readiness_v1=(5[1-9A-HJ-NP-Za-km-z]{47}),/.exec(c.detail??'');
    if(!m)continue;
    const row=members.get(c.hotkey)??{owner:m[2]!,versions:new Set<string>(),ok:0};
    if(row.owner!==m[2]) row.owner='';
    row.versions.add(m[1]!); row.ok++; members.set(c.hotkey,row);
  }
  let reports=0, unhealthy=0;
  for(const [h,row] of members){
    if(!row.owner || row.ok<3)continue;
    const s=stats[h], healthy=!!s&&!s.gated&&s.uptime>=0.85;
    const updated=row.versions.size===1&&row.versions.has(release.version);
    if(updated){reports++; if(!healthy) unhealthy++;}
    if(!healthy)continue;
    const key=persons?.get(row.owner)??row.owner;
    votes.set(key,updated&&(votes.get(key)??true));
  }
  const active=votes.size, adopted=[...votes.values()].filter(Boolean).length;
  const since=Math.max(notice,release.at);
  const paused=!persons||active<10||active*5<previousCount*4||!reports||unhealthy*10>=reports;
  const cut=paused||start<since+DAY||adopted*10<active*7 ? 0 : adopted*10>=active*9 ? 75 : 50;
  return {version:release.version,active,adopted,paused,cut,exclude:cut>0&&start>=since+7*DAY};
}
