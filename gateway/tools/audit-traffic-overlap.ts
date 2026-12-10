// Operator-only, read-only comparison of normal SN132 traffic. Run inside the gateway.
// bun build tools/audit-traffic-overlap.ts --target=bun --outfile=/tmp/audit-traffic.js
// docker exec -i kitani-subnet-gateway-1 bun - IP [IP ...] < /tmp/audit-traffic.js
// Use docker exec -e AUDIT_HOURS=72 for a longer lookback (24 by default).
import { SQL } from 'bun';
import { isIP } from 'node:net';
import { loadConfig } from '../src/config';

type Member = {hotkey:string; coldkey:string; uid:number; models:string[]};
type Job = {hotkey:string; model:string; start:number; end:number; prompt:number; output:number};
type LedgerRow = {hotkey:string; model:string; created_at:string; completed_at:string; prompt_tokens:string|number; completion_tokens:string|number};
const hour = 3_600_000;
const maxDuration = 600_000;
const maxRows = 150_000;

function median(values:number[]) {
  const a = [...values].sort((x,y)=>x-y);
  const m = Math.floor(a.length/2);
  return a.length % 2 ? a[m] : (a[m-1]+a[m])/2;
}

export function compareTraffic(members:Member[], jobs:Job[], since:number) {
  const ordered = [...jobs].sort((a,b)=>a.start-b.start);
  const observations=new Map<string,{job:Job; other:Job[]}[]>();
  const route=(hotkey:string,model:string)=>JSON.stringify([hotkey,model]);
  const served=new Map(members.map(m=>[m.hotkey,new Set<string>()]));
  let active:Job[] = [];
  for (let i=0; i<ordered.length;) {
    const start = ordered[i].start;
    active = active.filter(j=>j.end>start);
    let next=i+1;
    while (next<ordered.length && ordered[next].start===start) next++;
    const simultaneous=ordered.slice(i,next);
    if (active.length+simultaneous.length>128) throw Error('Observation concurrency budget exceeded; no partial estimates');
    for (const job of simultaneous) {
      if(job.start>=since) served.get(job.hotkey)?.add(job.model);
      if (start<since || job.output<32 || job.end-start<250 || active.some(j=>j.hotkey===job.hotkey)) continue;
      // Ledger timestamps can tie. Do not guess ordering within the group.
      if (simultaneous.length===1) {
        const id=route(job.hotkey,job.model), rows=observations.get(id) ?? [];
        rows.push({job,other:[...active]});
        observations.set(id,rows);
      }
    }
    active.push(...simultaneous);
    i=next;
  }
  const estimates=[];
  for (const target of members) for (const peer of members) {
    if (target===peer) continue;
    const current=target.models.filter(model=>peer.models.includes(model));
    const historical=[...served.get(target.hotkey)!].filter(model=>served.get(peer.hotkey)!.has(model));
    for (const model of new Set([...current,...historical])) {
      const buckets=new Map<string,{period:number; idle:number[]; busy:number[]}>();
      let idle=0, busy=0;
      for (const {job,other} of observations.get(route(target.hotkey,model)) ?? []) {
        const withPeer=other.some(j=>j.hotkey===peer.hotkey && j.model===model);
        if (other.some(j=>j.hotkey===peer.hotkey && j.model!==model)) continue;
        const background=other.filter(j=>j.hotkey!==peer.hotkey).length;
        const period=Math.floor(job.start/(2*hour));
        const key=[period,Math.floor(Math.log2(Math.max(1,job.prompt))),Math.floor(Math.log2(job.output)),background].join('/');
        const bucket=buckets.get(key) ?? {period,idle:[],busy:[]};
        bucket[withPeer?'busy':'idle'].push(job.output*1000/(job.end-job.start));
        if (withPeer) busy++; else idle++;
        buckets.set(key,bucket);
      }
      const ratios:number[]=[], idleRates:number[]=[], busyRates:number[]=[];
      const periods=new Map<number,number[]>();
      for (const b of buckets.values()) {
        const weight=Math.min(b.idle.length,b.busy.length);
        if (!weight) continue;
        const base=median(b.idle), concurrent=median(b.busy);
        const periodRatios=periods.get(b.period) ?? [];
        for (let i=0;i<weight;i++) {
          ratios.push(concurrent/base);
          periodRatios.push(concurrent/base);
          idleRates.push(base);
          busyRates.push(concurrent);
        }
        periods.set(b.period,periodRatios);
      }
      // These cutoffs describe data coverage only. They do not establish GPU sharing.
      const enough=ratios.length>=20 && periods.size>=3;
      const round=(x:number)=>Math.round(x*100)/100;
      estimates.push({target_uid:target.uid,peer_uid:peer.uid,model,currently_shared:current.includes(model),idle_count:idle,busy_count:busy,
        matched_per_condition:ratios.length,time_blocks:periods.size,status:enough?'estimated':'insufficient_data',
        blocks_with_lower_tps:enough?[...periods.values()].filter(values=>median(values)<1).length:null,
        largest_block_matches:Math.max(0,...[...periods.values()].map(values=>values.length)),
        idle_elapsed_tps:enough?round(median(idleRates)):null,busy_elapsed_tps:enough?round(median(busyRates)):null,
        change_percent:enough?round(100*(median(ratios)-1)):null});
    }
  }
  return estimates;
}

async function getJson(url:string|URL,init:RequestInit & {unix?:string}={}) {
  const res=await fetch(url,{...init,signal:AbortSignal.timeout(8000)});
  if (!res.ok) throw Error('Snapshot HTTP '+res.status);
  return res.json();
}

async function main(ips:string[],hours:number) {
  if (!ips.length || ips.length>3 || new Set(ips).size!==ips.length || ips.some(ip=>!isIP(ip))) throw Error('Expected one to three distinct IP addresses');
  if (![24,48,72].includes(hours)) throw Error('Audit window must be 24, 48 or 72 hours');
  const reg=await getJson(new URL('/v1/owners',process.env.KITANI_SUBNET_REGISTRY_URL));
  const age=Date.now()/1000-reg.synced_at;
  if (reg.netuid!==132 || !reg.block || !Number.isFinite(age) || age< -1 || age>=600) throw Error('Stale registry');
  const board=await getJson('http://127.0.0.1:8090/v1/subnet/leaderboard');
  const miners=new Map<string,{models:string[];online:boolean}>(board.miners.map((m:Member & {online:boolean})=>[m.hotkey,m]));
  const groups=new Map(ips.map(ip=>[ip,[] as Member[]]));
  const keys=Object.keys(reg.uids);
  for (let i=0;i<keys.length;i+=32) {
    const batch=keys.slice(i,i+32);
    const peers=await getJson('http://localhost/peers',{unix:'/run/kitani-audit/gateway.sock',method:'POST',body:JSON.stringify({keys:batch})});
    if(peers.length!==batch.length || peers.some((p:{hotkey:string},n:number)=>p.hotkey!==batch[n])) throw Error('Incomplete peer lookup');
    for (const p of peers) {
      const group=groups.get(p.peer?.replace(/^::ffff:(?=\d+\.)/i,''));
      if (!group) continue;
      const m=miners.get(p.hotkey);
      if(!m?.online || !reg.owners[p.hotkey]) throw Error('Membership changed; retry the snapshot');
      group.push({hotkey:p.hotkey,uid:reg.uids[p.hotkey],coldkey:reg.owners[p.hotkey],models:m.models});
    }
  }
  if ([...groups.values()].some(g=>g.length>20)) throw Error('Group exceeds the 20-hotkey audit limit');
  const cfg=loadConfig(), url=new URL(cfg.databaseUrl);
  if (url.searchParams.get('sslmode')==='verify-full'&&!cfg.databaseCa) throw Error('Missing database CA');
  url.searchParams.delete('sslmode');url.searchParams.delete('connect_timeout');
  const sql=new SQL(url.toString(),{max:1,...(cfg.databaseCa?{tls:{ca:cfg.databaseCa,rejectUnauthorized:true}}:{})});
  const asOf=Date.now(), since=asOf-hours*hour;
  const selected=[...groups.values()].flat().map(m=>m.hotkey).join(',');
  const epochMin=Math.floor((since-maxDuration)/(12_000*cfg.epochBlocks))-1;
  try {
    const data=await sql.begin(async tx=>{
      await tx`SET TRANSACTION READ ONLY`;
      await tx`SET LOCAL statement_timeout='12s'`;
      const rows:LedgerRow[]=await tx`SELECT s.hotkey,s.model,j.created_at,j.completed_at,j.prompt_tokens,j.completion_tokens
        FROM subnet_served s JOIN jobs j ON j.id=s.job_id AND j.model_id=s.model
        WHERE s.epoch>=${epochMin} AND s.hotkey=ANY(string_to_array(${selected},','))
          AND s.created_at>=${new Date(since-maxDuration)} AND s.created_at<=${new Date(asOf)}
          AND j.status='completed' AND j.completed_at IS NOT NULL LIMIT ${maxRows+1}`;
      const checks:{hotkey:string;ok_count:number;fail_count:number}[]=await tx`
        SELECT hotkey,COUNT(*) FILTER(WHERE ok)::int AS ok_count,COUNT(*) FILTER(WHERE NOT ok)::int AS fail_count
        FROM subnet_checks WHERE kind='liveness' AND hotkey=ANY(string_to_array(${selected},','))
          AND created_at>=${new Date(asOf-hour)} AND created_at<=${new Date(asOf)} GROUP BY hotkey`;
      return {rows,checks};
    });
    const {rows,checks}=data;
    if(rows.length>maxRows)throw Error('Row budget exceeded; no partial estimates');
    const jobs:Job[]=rows.map(r=>({hotkey:r.hotkey,model:r.model,start:Date.parse(r.created_at),end:Date.parse(r.completed_at),
      prompt:Number(r.prompt_tokens),output:Number(r.completion_tokens)})).filter(j=>j.start>=since-maxDuration && j.end<=asOf &&
      j.end>j.start && j.end-j.start<=maxDuration && Number.isSafeInteger(j.output) && j.output>=0 && Number.isSafeInteger(j.prompt) && j.prompt>=0);
    return {as_of:new Date(asOf).toISOString(),since:new Date(since).toISOString(),registry_block:reg.block,
      metric:'Completion tokens per API elapsed second. Peer busy means a recorded same-model job had already started. Current IP membership is used only to select hotkeys.',
      groups:[...groups].map(([ip,members])=>{
        members.sort((a,b)=>a.uid-b.uid);
        const memberKeys=new Set(members.map(m=>m.hotkey));
        const groupJobs=jobs.filter(j=>memberKeys.has(j.hotkey));
        return {ip,members,liveness_last_hour:checks.filter(c=>memberKeys.has(c.hotkey)),completed_requests:groupJobs.filter(j=>j.start>=since).length,
          directions:compareTraffic(members,groupJobs,since)};
      })};
  } finally {await sql.close();}
}

if (import.meta.main) {
  try {console.log(JSON.stringify(await main(process.argv.slice(2),Number(process.env.AUDIT_HOURS ?? 24))));}
  catch(error) { console.error(error instanceof Error ? error.message : 'Audit failed'); process.exitCode=1; }
}
