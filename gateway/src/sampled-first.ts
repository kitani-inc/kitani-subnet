import type { SpotTrace } from './spot-audit';
import type { Position } from './verify';

// Only consider a single first-position disagreement with four of five
// alternatives in common on BOTH peers and their independent retries.
export function borderlineFirst(trace:SpotTrace, miner:string) {
  const c=trace.checks;
  if (trace.sampled!==true || c.map(x=>x.source).join(',')!=='peer,retry,peer,retry,reference,mutual'
      || c[4].score!==null || !c[0].verifier || !c[2].verifier ||
      new Set([miner,c[0].verifier,c[2].verifier]).size!==3 ||
      c[0].verifier!==c[1].verifier || c[2].verifier!==c[3].verifier) return false;
  const mutual=c[5].score;
  return mutual?.verdict==='pass' && mutual.compared===16 && mutual.outside===0 &&
    mutual.overlap>=trace.thresholds.overlap && typeof mutual.distance==='number' &&
    mutual.distance<=trace.thresholds.distance && c.slice(0,4).every(({score:s})=>
      s?.verdict==='fail' && s.compared===1 && s.outside===1 && s.overlap===4/6 &&
      typeof s.distance==='number' && s.distance>=0 && s.distance<=Math.min(.30,trace.thresholds.distance));
}

export function corroboratesFirst(candidate:Position, peer:Position, wide:Position, topK:unknown) {
  const ordered=(p:Position)=>[...p.top].sort((a,b)=>b.logprob-a.logprob);
  const [a,b,w]=[candidate,peer,wide].map(ordered);
  if (a.length!==5 || b.length!==5 || w.length!==10 ||
      [a,b,w].some(list=>new Set(list.map(x=>x.token)).size!==list.length ||
        list.some(x=>!Number.isFinite(x.logprob)||x.logprob>0.001))) return false;
  if (peer.token!==b[0].token || wide.token!==peer.token || a[0].token!==peer.token) return false;
  const rank=w.findIndex(x=>x.token===candidate.token)+1;
  if (rank<6 || (topK!==undefined && topK!==-1 && topK!==0 &&
      !(typeof topK==='number' && Number.isInteger(topK) && topK>=rank))) return false;
  // Require the complete reported top five to be plausible. A candidate may
  // sample outside its own top five, but cannot invent an arbitrary token.
  return [...a,...b].every(x=>w.some(y=>y.token===x.token && Math.abs(x.logprob-y.logprob)<=.5));
}
