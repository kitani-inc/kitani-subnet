import type { SQL } from 'bun';
import { agreement, type Position, type Thresholds } from './verify';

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
