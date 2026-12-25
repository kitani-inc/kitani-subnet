// Read-only historical replay. No requests, model outputs or live eligibility lists.
import { Database } from 'bun:sqlite';
import { SpotAudit, type SpotTrace } from '../src/spot-audit';
const db = new Database(process.argv[2],{readonly:true});
const end=Date.now();
let now=end-7*86400000;
const scratch=new SpotAudit(':memory:',()=>now);
const policy=scratch.reliability;
const keys=new Map<string,Set<string>>();
let checks=0, penalties=0, restricted=0, monitored=0, overShare=0, panels=0;
for (const row of db.query<{at_ms:number;model:string;outcome:string;evidence:string},[number,number]>(
  'SELECT at_ms,model,outcome,evidence FROM spot_audit WHERE at_ms>? AND at_ms<=? ORDER BY at_ms,id').iterate(now,end)) {
  now=row.at_ms;
  const trace:SpotTrace=JSON.parse(row.evidence), model=row.model;
  const peers=trace.checks.filter(c=>c.source==='peer' && c.verifier).map(c=>c.verifier!);
  const busy=policy.busyOwners(model,k=>k);
  if (peers.length) panels++;
  if (peers.some(k=>busy.has(k))) overShare++;
  if (row.outcome==='miner_caught') {
    penalties++;
    const statuses=peers.map(k=>policy.status(model,k));
    if (statuses.some(s=>s.suspended||s.review)) restricted++;
    if (statuses.some(s=>s.audit)) monitored++;
  }
  const group=keys.get(model)??new Set<string>();
  for (const c of trace.checks) if (c.verifier) group.add(c.verifier);
  keys.set(model,group);
  policy.observe(model,trace);
  checks++;
}
now=end;
console.log({checks,panels,overShare,penalties,monitored,restricted});
for (const [model,group] of keys) for (const k of group) {
  const s=policy.status(model,k);
  if (s.audit||s.suspended||s.review) console.log(model,k.slice(0,6),JSON.stringify(s));
}
scratch.close();
db.close();
