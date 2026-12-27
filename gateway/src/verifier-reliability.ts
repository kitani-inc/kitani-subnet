import type { Database } from 'bun:sqlite';
import type { SpotTrace } from './spot-audit';

const DAY = 86_400_000;
type Sample = {at:number; failed:boolean};
type History = {pairs:Sample[]; controls:Sample[]; until:number; recovery:Set<string>};
type Evidence = Pick<SpotTrace,'checks'>;

function rate(samples:Sample[], n:number, percent:number) {
  return samples.length >= n && samples.filter(x=>x.failed).length*100 >= samples.length*percent;
}

// Peer splits are symmetric and selected for disagreement. Only a gateway
// fingerprint can attribute an error. Never convert a split into a negative vote.
export class VerifierReliability {
  private history = new Map<string,History>();
  private panels = new Map<string,{at:number;keys:string[]}[]>();
  private pending = new Set<string>();
  constructor(private db:Database, private now=Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS verifier_hold (
      id TEXT PRIMARY KEY, until_ms INTEGER NOT NULL, recovery TEXT NOT NULL, reset_ms INTEGER NOT NULL)`);
    const reset = new Map<string,number>();
    for (const row of db.query<{id:string;until_ms:number;recovery:string;reset_ms:number},[]>(`SELECT * FROM verifier_hold`).all()) {
      const h = this.get(row.id);
      h.until=row.until_ms;
      h.recovery=new Set(JSON.parse(row.recovery));
      reset.set(row.id,row.reset_ms);
    }
    for (const row of db.query<{model:string;at_ms:number;evidence:string},[number]>(
      'SELECT model,at_ms,evidence FROM spot_audit WHERE at_ms>? ORDER BY at_ms,id').iterate(now()-7*DAY)) {
      this.observe(row.model,JSON.parse(row.evidence),row.at_ms,reset);
    }
  }
  private get(id:string) {
    let h=this.history.get(id);
    if (!h) {
      h={pairs:[],controls:[],until:0,recovery:new Set()};
      this.history.set(id,h);
    }
    const cutoff=this.now()-7*DAY;
    for (const a of [h.pairs,h.controls]) while (a.length && a[0].at<=cutoff) a.shift();
    return h;
  }
  private save(id:string,h:History,reset=0) {
    this.db.query('INSERT OR REPLACE INTO verifier_hold(id,until_ms,recovery,reset_ms) VALUES(?,?,?,?)')
      .run(id,h.until,JSON.stringify([...h.recovery]),reset);
  }
  observe(model:string, trace:Evidence, at=this.now(), replay?:Map<string,number>) {
    const peers=trace.checks.filter(c=>c.source==='peer' && c.verifier).map(c=>c.verifier!);
    if (peers.length) {
      const panels=this.panels.get(model) ?? [];
      panels.push({at,keys:peers});
      if (panels.length>100) panels.shift();
      this.panels.set(model,panels);
    }
    const mutual=trace.checks.find(c=>c.source==='mutual')?.score?.verdict;
    if (peers.length===2 && peers[0]!==peers[1] && (mutual==='pass'||mutual==='fail')) {
      for (const key of peers) this.get(model+'|'+key).pairs.push({at,failed:mutual==='fail'});
    }
    // A retry is not a second independent observation.
    const control=trace.checks.find(c=>c.source==='known'||c.source==='control');
    if (!control?.verifier || typeof control.score?.pass!=='boolean') return;
    const id=model+'|'+control.verifier, h=this.get(id);
    if (replay && at<=(replay.get(id)??0)) return;
    const failed=!control.score.pass;
    h.controls.push({at,failed});
    if (replay && replay.has(id)) return;
    if (h.until) {
      if (at<h.until || !control.probeTag) return;
      if (failed) { h.until=at+DAY; h.recovery.clear(); }
      else h.recovery.add(control.probeTag);
      if (h.recovery.size>=3) {
        h.until=0; h.recovery.clear(); h.controls=[];
        this.save(id,h,at);
      } else this.save(id,h);
    } else if (rate(h.controls,30,80)) {
      h.until=at+DAY;
      this.save(id,h);
    }
  }
  status(model:string,key:string) {
    const h=this.get(model+'|'+key);
    const review=rate(h.controls,20,70);
    return {pairs:h.pairs.length,disagreements:h.pairs.filter(x=>x.failed).length,controls:h.controls.length,
      suspended:!!h.until,review, audit:h.until ? this.now()>=h.until : review||rate(h.pairs,20,70)};
  }
  // Limit by owner, so adding keys doesn't increase rotation share. In thin
  // pools keep eligible fallbacks rather than dropping verification coverage.
  rotationCounts(model:string, owner:(key:string)=>string) {
    const panels=this.panels.get(model)??[];
    const counts=new Map<string,number>();
    for (const {keys} of panels.filter(p=>p.at>this.now()-7*DAY).slice(-99)) for (const o of new Set(keys.map(owner))) counts.set(o,(counts.get(o)??0)+1);
    return counts;
  }
  // Count co-assignments, not verdicts: a malicious miner cannot nominate
  // specific reviewers for demotion by sending bad replies to them.
  pairCounts(model:string, first:string, owner:(key:string)=>string) {
    const counts=new Map<string,number>();
    for(const {keys} of (this.panels.get(model)??[]).filter(p=>p.at>this.now()-7*DAY).slice(-99)) {
      const pair=new Set(keys.map(owner));
      if(pair.size===2 && pair.delete(first)) {
        for(const other of pair) counts.set(other,(counts.get(other)??0)+1);
      }
    }
    return counts;
  }
  async exclusive(model:string,key:string,fn:()=>Promise<void>) {
    const id=model+'|'+key;
    if (this.pending.has(id)) return;
    this.pending.add(id);
    try {await fn();} finally {this.pending.delete(id);}
  }
}
