import { randomInt } from 'node:crypto';

// Pair hints stay inside the gateway; the network address is never logged.
export interface PairCandidate {model:string; keys:[string,string]}
type SampledPair = PairCandidate & {eligibleRoutes: number};
type Selection = (PairCandidate & {mode: 'automatic_pair'; reason: 'address_model_nomination'})
  | (SampledPair & {mode: 'sampled_inference_pair'; reason: 'uniform_idle_routes' | 'no_due_nomination'});

/** Sample two different model routes with equal probability, irrespective of owner, address or client version. */
export function sampleInferencePair(model: string, keys: string[], draw = (n: number) => randomInt(n)): SampledPair | undefined {
  const routes = [...new Set(keys)];
  if (routes.length < 2) return;
  const first = draw(routes.length), second = draw(routes.length - 1);
  return { model, keys: [routes[first], routes[second < first ? second : second + 1]], eligibleRoutes: routes.length };
}
export function candidatePairs(slots: {peer:string; model:string; hotkey:string; ready?:boolean}[]): PairCandidate[] {
  const groups = new Map<string, Map<string,Map<string,boolean>>>();
  for (const {peer,model,hotkey,ready} of slots) {
    if (!peer || peer === 'unknown') continue;
    const models = groups.get(peer) ?? new Map<string,Map<string,boolean>>();
    const keys = models.get(model) ?? new Map<string,boolean>();
    keys.set(hotkey,ready!==false); models.set(model,keys); groups.set(peer,models);
  }
  const pairs:PairCandidate[]=[];
  for (const models of groups.values()) for (const [model, keys] of models) {
    // A large NAT or proxy is a weak hint and would generate quadratic probe traffic.
    if (keys.size>8) continue;
    const list=[...keys.keys()].filter(k=>keys.get(k)).sort();
    for(let i=0;i<list.length;i++) for(let j=i+1;j<list.length;j++)
      pairs.push({model,keys:[list[i],list[j]]});
  }
  return pairs;
}

export class PairChecks {
  private history = new Map<string,{at:number; streak:number}>();
  private sampleNext = false;
  constructor(private now=Date.now) {}
  private id(p:PairCandidate) {return JSON.stringify([p.model,...p.keys]);}
  select(pairs:PairCandidate[]) {
    const now=this.now();
    for(const [id,h] of this.history) if(now-h.at>=86_400_000) this.history.delete(id);
    const candidates = pairs.filter(p=>now-(this.history.get(this.id(p))?.at??-Infinity)>=1800_000);
    // Prefer a second/third measurement before moving to new pairs, then rotate.
    const rank=(p:PairCandidate)=>{const h=this.history.get(this.id(p));return h && h.streak>0 && h.streak<3 ? 0 : h?2:1;};
    candidates.sort((a,b)=>rank(a)-rank(b)||(this.history.get(this.id(a))?.at??0)-(this.history.get(this.id(b))?.at??0)||this.id(a).localeCompare(this.id(b)));
    const p=candidates[0];
    if(p){const id=this.id(p);this.history.set(id,{at:now,streak:this.history.get(id)?.streak??0});}
    return p;
  }

  /** A sampled observation has no nomination or repeat-evidence history. */
  next(nominations: () => PairCandidate[], sample?: () => SampledPair | undefined): Selection | undefined {
    const samplingFirst = this.sampleNext && !!sample;
    if (samplingFirst) {
      const pair = sample();
      if (pair) { this.sampleNext = false; return { ...pair, mode: 'sampled_inference_pair', reason: 'uniform_idle_routes' }; }
    }
    const nominated = this.select(nominations());
    if (nominated) {
      this.sampleNext = true;
      return { ...nominated, mode: 'automatic_pair', reason: 'address_model_nomination' };
    }
    if (!samplingFirst) {
      const pair = sample?.();
      if (pair) return { ...pair, mode: 'sampled_inference_pair', reason: 'no_due_nomination' };
    }
  }
  record(p: PairCandidate, ratio: number | null, retained: number[] | null) {
    const h = this.history.get(this.id(p));
    if (!h) return 'inconclusive';
    if (ratio === null || !Number.isFinite(ratio) || ratio <= 0 || retained?.length !== 2 ||
        retained.some(r => !Number.isFinite(r) || r <= 0)) {
      h.streak = 0;
      return 'inconclusive';
    }
    const bothSlower = retained.every(r => r < 0.8);
    h.streak = ratio < 0.70 && bothSlower ? Math.min(3, h.streak + 1) : 0;
    if (h.streak === 3) return 'capacity_review';
    return ratio < 0.70 && !bothSlower ? 'unconfirmed_pair_contention' : 'measured';
  }
}
