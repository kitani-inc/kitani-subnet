import type { SQL } from 'bun';
import { randomInt } from 'node:crypto';
import { agreement, positionsFromChunks, probeBody, sameProbes, scoreFingerprint, type Fingerprint, type Position, type Thresholds } from './verify';
import type { SpotTrace } from './spot-audit';

// Replayed RTX 5090 profiles can disagree over low-probability alternatives
// even with identical output. This check can only request an inconclusive
// review after a normal fail. It cannot establish a pass.
export function tailOnly(peer:Position[], original:Position[], t:Thresholds) {
  if (peer.length<16 || original.length<16 || t.overlap!==.82 || t.distance!==.5) return false;
  const a=peer.slice(0,16), b=original.slice(0,16);
  const valid=(p:Position)=>{
    const entries=new Map(p.top.map(x=>[x.token,x.logprob]));
    if (!p.token || p.top.length!==5 || entries.size!==5 || !entries.has(p.token) ||
        p.top.some(x=>!x.token || !Number.isFinite(x.logprob) || x.logprob>.001)) return;
    const best=entries.get(p.token)!;
    if (best!==Math.max(...entries.values()) || best < -7 ||
        p.top.reduce((n,x)=>n+Math.exp(x.logprob),0)>1.01) return;
    return entries;
  };
  for (let i=0;i<16;i++) {
    if (a[i].token!==b[i].token) return false;
    const x=valid(a[i]), y=valid(b[i]);
    if (!x || !y || Math.abs(x.get(a[i].token)!-y.get(b[i].token)!)>.3) return false;
    const union=new Set([...x.keys(),...y.keys()]);
    if (union.size>7) return false;
    for (const token of union) {
      const l=x.get(token), r=y.get(token);
      if (l===undefined || r===undefined) {
        if (Math.max(l??-Infinity,r??-Infinity)>=-8) return false;
      } else if (Math.abs(l-r)>4) return false;
    }
  }
  const full=agreement(a,b,t);
  return !full.pass && !full.outside && full.overlap>=.76 && full.distance<=.685 &&
    agreement(a,b,t,-7).pass;
}

// Check the gateway's SSH observations, never a miner's self-declared GPU.
// Require a recent independent routine model recheck on the target.
export async function driftHardware(sql:SQL, model:string, miner:string, voters:string[]) {
  if(new Set([miner,...voters]).size!==3 || voters.length!==2) return;
  const rows:{hotkey:string;gpu:string}[]=await sql`
    SELECT k.hotkey,r.gpus->0->>'uuid' gpu
    FROM jsonb_array_elements_text(${JSON.stringify([miner,...voters])}::text::jsonb) k(hotkey)
    JOIN subnet_hardware_hosts h USING(hotkey)
    CROSS JOIN LATERAL (SELECT ok,gpus,checked_at FROM subnet_hardware_results
      WHERE hotkey=k.hotkey AND mode='active' ORDER BY checked_at DESC,id DESC LIMIT 1) r
    WHERE r.ok AND r.checked_at>=h.registered_at AND r.checked_at>now()-interval '6 hours'
      AND jsonb_array_length(r.gpus)=1 AND r.gpus->0->>'class'='rtx5090'
      AND EXISTS (SELECT 1 FROM subnet_checks WHERE hotkey=${miner} AND model=${model}
        AND kind='verify' AND ok AND coalesce(detail,'') NOT LIKE 'admission:%'
        AND created_at>now()-interval '2 hours')
      AND NOT EXISTS (SELECT 1 FROM subnet_checks WHERE hotkey=${miner} AND NOT ok
        AND kind IN ('spot','verify','hardware','verifier') AND created_at>now()-interval '24 hours')`;
  if (rows.length!==3 || rows.some(r=>!r.gpu) || new Set(rows.map(r=>r.gpu.toLowerCase())).size!==3) return;
  return rows.find(r=>r.hotkey===miner)?.gpu.toLowerCase();
}

export const qwen38='qwen/qwen3.8-27b-uncensored';

// Historical evidence does not include tokens. This predicate alone is never a waiver.
// Require a narrow distance-only miss reproduced on all four runs, two independent
// voters with identical distributions, and no contradictory referee or reviewer.
export function narrowGreedy(trace:SpotTrace) {
  const c=trace.checks, t=trace.thresholds;
  if (trace.model!==qwen38 || trace.sampled!==false || t.top1!==.75 || t.overlap!==.82 || t.distance!==.5 ||
      c.map(x=>x.source).join(',')!=='peer,retry,peer,retry,reference,mutual' || c[4].score!==null ||
      !c[0].verifier || !c[2].verifier || new Set([trace.miner,c[0].verifier,c[2].verifier]).size!==3 ||
      c[0].verifier!==c[1].verifier || c[2].verifier!==c[3].verifier) return false;
  const mutual=c[5].score, first=c[0].score;
  return !!first && Number.isInteger(first.compared) && first.compared>=10 && first.compared<=16 &&
    mutual?.verdict==='pass' && mutual.compared===first.compared && mutual.outside===0 &&
    mutual.overlap===1 && mutual.distance===0 && c.slice(0,4).every(({score:s})=>
      s?.verdict==='fail' && s.outside===0 && s.compared===first.compared &&
      s.distance===first.distance && typeof s.distance==='number' && s.distance>.5 && s.distance<=.55 &&
      s.overlap===first.overlap && s.overlap>=.82 && s.overlap<=1 && s.sampledTailBoundary===false);
}

function validGreedy(p:Position) {
  return !!p.token && p.top.length===5 && new Set(p.top.map(x=>x.token)).size===5 &&
    p.top.every(x=>x.token && Number.isFinite(x.logprob) && x.logprob<=0) &&
    p.top.reduce((n,x)=>n+Math.exp(x.logprob),0)<=1.01 &&
    p.top.some(x=>x.token===p.token && x.logprob===Math.max(...p.top.map(t=>t.logprob)));
}

// Full live evidence is strictly stronger than the retained audit. A split
// even at the last token, an omitted position or a dominant change fails.
export function matchingGreedy(trace:SpotTrace, observed:Position[], runs:Position[][]) {
  if (!narrowGreedy(trace) || runs.length!==4) return false;
  const n=trace.checks[0].score!.compared;
  const original=observed.slice(0,16);
  return original.length===n && original.every(validGreedy) && runs.every(run=>{
    if (run.length!==n || !agreement(run,original,trace.thresholds,-7).pass) return false;
    return run.every((p,i)=>{
      const q=original[i];
      if (!validGreedy(p) || p.token!==q.token) return false;
      const a=new Map(p.top.map(x=>[x.token,x.logprob]));
      const b=new Map(q.top.map(x=>[x.token,x.logprob]));
      const ref=runs[0][i].top;
      if (!ref.every(x=>a.get(x.token)===x.logprob) || Math.abs(a.get(p.token)!-b.get(p.token)!)>.3) return false;
      for(const token of new Set([...a.keys(),...b.keys()])) {
        const x=a.get(token)??-Infinity,y=b.get(token)??-Infinity;
        if (!Number.isFinite(x+y)) {
          if (Math.max(x,y)>=-6) return false;
        } else if (Math.abs(x-y)>(Math.max(x,y)>=-3 ? 1 : 4)) return false;
      }
      return true;
    });
  });
}

// Blind, gateway-selected probes. Both must pass against ONE already admitted
// 5090 profile, at that profile's original thresholds. No seeding, no credits.
export async function checkDriftControls(fp:Fingerprint, collect:(body:Record<string,unknown>,n:number)=>Promise<unknown[]>) {
  if (fp.model!==qwen38 || fp.max_tokens!==16) return false;
  const profiles=(fp.variants??[]).filter(f=>/^rtx5090(?:ref[23])?$/.test(f.hardware??'') &&
    sameProbes(fp,f) && f.thresholds.top1>=.75 && f.thresholds.distance<=.5 && f.thresholds.overlap>=.82);
  const pool=fp.probes.filter(p=>p.positions.length===16);
  if (!profiles.length || pool.length<2) return false;
  const [one]=pool.splice(randomInt(pool.length),1);
  const rest=pool.filter(p=>p.id!==one.id && JSON.stringify(p.messages)!==JSON.stringify(one.messages));
  if (!rest.length) return false;
  const results=new Map<string,Position[]>();
  for(const p of [one,rest[randomInt(rest.length)]]) {
    const run=positionsFromChunks(await collect(probeBody(fp,p),16));
    if(run.length!==16 || !run.every(validGreedy)) return false;
    results.set(p.id,run);
  }
  return profiles.some(f=>{
    const probes=f.probes.filter(p=>results.has(p.id));
    return probes.length===2 && probes.every(p=>p.positions.length===16 &&
      scoreFingerprint({...f,probes:[p]},results).pass);
  });
}
