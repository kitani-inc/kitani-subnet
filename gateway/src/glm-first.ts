import { agreement, MIN_SPOT_POSITIONS, type Position, type TopToken } from './verify';
import type { SpotTrace } from './spot-audit';
import type { Hub } from './hub';

export const GLM_FLASH = 'z-ai/glm-5.3-flash-uncensored';
const length = 16;
type Request = Record<string,unknown>;

// Bind the evidence to the same distinct operators and networks from
// before the first replay until both expanded runs finish.
export function bindGlmPeers(hub: Hub, miner: string, a: string, b: string) {
  const keys = [miner,a,b];
  const owners = keys.map(k=>hub.sessionOwner?.(k)), ips = keys.map(k=>hub.auditPeer?.(k));
  if (!owners.every(Boolean) || !ips.every(Boolean) || new Set(keys).size !== 3 ||
      new Set(owners).size !== 3 || new Set(ips).size !== 3) return undefined;
  return () => keys.every((k,i)=>hub.sessionOwner(k) === owners[i] && hub.auditPeer(k) === ips[i]);
}

function ordered(p: Position, width: number) {
  if (p.top.length !== width || new Set(p.top.map(t=>t.token)).size !== width ||
      p.top.some(t=>!t.token || !Number.isFinite(t.logprob) || t.logprob > 0)) return null;
  return [...p.top].sort((a,b)=>b.logprob-a.logprob);
}

// A short shared greedy prefix is different from an incomplete replay. Keep
// all four complete runs in memory only. Never derive this from audit averages.
export function canRecheckGlm(trace: SpotTrace, body: Request, observed: Position[], runs: Position[][]) {
  if (trace.model !== GLM_FLASH || body.model !== GLM_FLASH || !trace.sampled ||
      typeof body.temperature !== 'number' || !Number.isFinite(body.temperature) || body.temperature < .01 ||
      (body.top_k !== undefined && body.top_k !== -1 && body.top_k !== 0 &&
        !(typeof body.top_k === 'number' && Number.isInteger(body.top_k) && body.top_k >= 6)) ||
      (body.top_p !== undefined && !(typeof body.top_p === 'number' && body.top_p > 0 && body.top_p <= 1)) ||
      (body.min_p !== undefined && body.min_p !== 0) || body.logit_bias !== undefined ||
      observed.length < length || runs.length !== 4) return false;
  const c = trace.checks, mutual = c[5]?.score;
  if (c.map(x=>x.source).join(',') !== 'peer,retry,peer,retry,reference,mutual' ||
      c[4].score !== null || mutual?.verdict !== 'pass' || mutual.outside !== 0 ||
      mutual.compared < MIN_SPOT_POSITIONS || !c.slice(0,4).every(({score:s})=>
        s?.verdict === 'fail' && s.compared === 1 && s.outside === 1 &&
        (s.overlap === 3/7 || s.overlap === 4/6) && s.distance !== null &&
        s.distance <= Math.min(.5,trace.thresholds.distance))) return false;

  const chosen = observed[0], top = ordered(chosen,5);
  if (observed.slice(1,length).some(p=>!ordered(p,5)) ||
      !top || chosen.logprob === undefined || !Number.isFinite(chosen.logprob) || chosen.logprob > 0 ||
      top.slice(0,3).some(t=>t.token === chosen.token) ||
      top.some(t=>t.token === chosen.token && t.logprob !== chosen.logprob) ||
      (!top.some(t=>t.token === chosen.token) && chosen.logprob > top[4].logprob)) return false;
  return runs.every(run=>{
    if (run.length < length || run.slice(1,length).some(p=>ordered(p,5)?.[0].token !== p.token)) return false;
    const peer = ordered(run[0],5);
    return peer && run[0].token === peer[0].token && !peer.some(t=>t.token === chosen.token) &&
      peer.slice(0,3).every((t,i)=>t.token === top[i].token);
  });
}

function allowed(top: TopToken[], token: string, body: Request) {
  const i = top.findIndex(t=>t.token === token);
  const k = typeof body.top_k === 'number' && body.top_k > 0 ? body.top_k : top.length;
  if (i < 5 || i >= k) return false;
  // Normalize only known candidates. Omitting any remaining mass gives
  // an upper bound on the nucleus mass ahead of the sampled token.
  const weights = top.slice(0,k).map(t=>Math.exp((t.logprob-top[0].logprob)/(body.temperature as number)));
  const sum = (xs: number[]) => xs.reduce((a,b)=>a+b,0);
  return weights[i] > 0 && sum(weights.slice(0,i)) < Number(body.top_p ?? 1) * sum(weights);
}

// Only called after canRecheckGlm. A new pair of complete greedy replays
// must agree through all 16 positions and independently explain every first
// distribution, including the actual sampled logprob even outside its top 5.
export function confirmsGlm(trace: SpotTrace, body: Request, chosen: Position, runs: Position[][],
                            a: Position[], b: Position[]) {
  if (a.length < length || b.length < length) return false;
  const narrow: Position[][] = [[],[]];
  const evidence = [chosen,...runs.map(r=>r[0])].flatMap(p=>p.top);
  evidence.push({token:chosen.token,logprob:chosen.logprob!});
  const leaders = ordered(chosen,5)!.slice(0,3);
  for (const [j,replay] of [a,b].entries()) {
    for (const p of replay.slice(0,length)) {
      const wide = ordered(p,10);
      if (!wide || p.token !== wide[0].token) return false;
      if (!narrow[j].length && (!allowed(wide,chosen.token,body) ||
          !leaders.every((t,i)=>t.token === wide[i].token) ||
          !evidence.every(t=>wide.some(w=>w.token === t.token &&
            Math.abs(t.logprob-w.logprob) <= Math.min(.5,trace.thresholds.distance))))) return false;
      narrow[j].push({token:p.token,top:wide.slice(0,5)});
    }
  }
  return narrow[0].every((p,i)=>p.token === narrow[1][i].token) &&
    agreement(narrow[0],narrow[1],trace.thresholds).pass;
}
