// Pair hints stay inside the gateway; the network address is never logged.
export interface PairCandidate {model:string; keys:[string,string]}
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
  private history = new Map<string,{at:number; ratios:number[]}>();
  constructor(private now=Date.now) {}
  private id(p:PairCandidate) {return JSON.stringify([p.model,...p.keys]);}
  select(pairs:PairCandidate[]) {
    const now=this.now();
    for(const [id,h] of this.history) if(now-h.at>=86_400_000) this.history.delete(id);
    const candidates = pairs.filter(p=>now-(this.history.get(this.id(p))?.at??-Infinity)>=1800_000);
    // Prefer a second/third measurement before moving to new pairs, then rotate.
    const rank=(p:PairCandidate)=>{const h=this.history.get(this.id(p));return h && h.ratios.length>0 && h.ratios.length<3 ? 0 : h?2:1;};
    candidates.sort((a,b)=>rank(a)-rank(b)||(this.history.get(this.id(a))?.at??0)-(this.history.get(this.id(b))?.at??0)||this.id(a).localeCompare(this.id(b)));
    const p=candidates[0];
    if(p){const id=this.id(p);this.history.set(id,{at:now,ratios:this.history.get(id)?.ratios??[]});}
    return p;
  }
  record(p:PairCandidate,ratio:number|null){
    const h=this.history.get(this.id(p));
    if(!h || ratio===null || !Number.isFinite(ratio)) return 'inconclusive';
    h.ratios=[...h.ratios.slice(-2),ratio];
    return h.ratios.length===3 && h.ratios.every(n=>n<0.70) ? 'capacity_review' : 'measured';
  }
}
