import { createHash } from 'node:crypto';
import { VerifierReliability } from './verifier-reliability';
import { Database } from 'bun:sqlite';
import type { Outcome } from './spot';
import type { Thresholds } from './verify';

export type SpotScore = {
  verdict?: 'pass'|'fail'|'short'; pass?: boolean; compared: number; overlap: number;
  distance: number|null; outside?: number; sampledTailBoundary?: boolean;
};
export type SpotTrace = {
  model: string; miner: string; sampled: boolean; tailConfirmed?:boolean; glmWideConfirmed?:boolean; driftDeferred?:boolean; greedyControls?:boolean; thresholds: Thresholds;
  checks: {source: 'peer'|'retry'|'mutual'|'reference'|'known'|'control'|'third_peer'|'independent_reference'|'review_vs_peer'; verifier?: string; probeTag?:string; score: SpotScore|null}[];
};
export type SpotResult = Outcome|'error'|'control';
const retention = 14 * 86_400_000;
const limit = 50_000;

// Project each field explicitly. Never serialize a request, check object, error or token.
function project(trace: SpotTrace) {
  const {top1,overlap,distance} = trace.thresholds;
  return JSON.stringify({version:3, driftDeferred:trace.driftDeferred, greedyControls:trace.greedyControls, tailConfirmed:trace.tailConfirmed, glmWideConfirmed:trace.glmWideConfirmed, sampled:trace.sampled, thresholds:{top1,overlap,distance},
    checks:trace.checks.map(({source, verifier, score, probeTag})=>({source, verifier,
      probeTag:source==='control' && /^[a-f0-9]{16}$/.test(probeTag??'') ? probeTag : undefined,
      score:score && {verdict:score.verdict, pass:score.pass, compared:score.compared, overlap:score.overlap,
        distance:score.distance, outside:score.outside, sampledTailBoundary:score.sampledTailBoundary}}))});
}

/** Private, bounded storage on the gateway's persistent capacity volume. */
export class SpotAudit {
  readonly reliability: VerifierReliability;
  private db: Database;
  private nextSweep = 0;
  constructor(path:string, private now = Date.now) {
    this.db = new Database(path,{create:true});
    this.db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA busy_timeout=50;
      CREATE TABLE IF NOT EXISTS drift_cooldown (key TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS spot_audit (
        id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, epoch INTEGER NOT NULL,
        model TEXT NOT NULL, miner TEXT NOT NULL, outcome TEXT NOT NULL, evidence TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS spot_audit_miner ON spot_audit(miner,at_ms);
      CREATE INDEX IF NOT EXISTS spot_audit_time ON spot_audit(at_ms);`);
    this.sweep();
    this.reliability = new VerifierReliability(this.db,now);
  }
  claimDrift(miner:string, owner:string, gpu:string, controlled=false) {
    if (!miner || !owner || !gpu) return false;
    const keys=[miner,owner,gpu].map(k=>createHash('sha256').update(k).digest('hex'));
    return this.db.transaction(()=>{
      const now=this.now();
      this.db.query('DELETE FROM drift_cooldown WHERE until_ms<=?').run(now);
      // Up to one extra fully controlled check in the same ten-minute
      // cluster. A change of key, owner or GPU cannot use this reservation.
      const pair='q38:'+keys.join(':');
      if (keys.some(k=>this.db.query('SELECT 1 FROM drift_cooldown WHERE key=?').get(k))) {
        return controlled && this.db.query('DELETE FROM drift_cooldown WHERE key=?').run(pair).changes===1;
      }
      if (controlled) this.db.query('INSERT INTO drift_cooldown VALUES (?,?)').run(pair,now+600000);
      for (const k of new Set(keys)) this.db.query('INSERT INTO drift_cooldown VALUES (?,?)').run(k,now+86_400_000);
      return true;
    }).immediate();
  }
  sweep() {
    this.db.query('DELETE FROM drift_cooldown WHERE until_ms<=?').run(this.now());
    const now=this.now();
    this.db.query('DELETE FROM spot_audit WHERE at_ms < ?').run(now-retention);
    this.nextSweep=now+3_600_000;
  }
  record(epoch:number, trace:SpotTrace, outcome:SpotResult) {
    if(this.now()>=this.nextSweep) this.sweep();
    const {lastInsertRowid}=this.db.query('INSERT INTO spot_audit(at_ms,epoch,model,miner,outcome,evidence) VALUES(?,?,?,?,?,?)')
      .run(this.now(),epoch,trace.model,trace.miner,outcome,project(trace));
    this.reliability.observe(trace.model,trace);
    const id=Number(lastInsertRowid);
    if(id>limit) this.db.query('DELETE FROM spot_audit WHERE id<=?').run(id-limit);
  }
  spreadIncidents(model:string|null,start:number,end:number) {
    return this.db.query<{epoch:number;miner:string;at_ms:number;evidence:string;model:string},[string|null,string|null,number,number]>(
      "SELECT epoch,miner,at_ms,evidence,model FROM spot_audit WHERE outcome='miner_caught' AND (? IS NULL OR model=?) AND epoch>=? AND epoch<?"
    ).all(model,model,start,end);
  }
  // A known-answer audit's miner column is the customer job's origin.
  // Only the two embedded verifier fields identify the operator being graded.
  knownAnswerIncident(model:string,epoch:number,at:number) {
    const rows=this.db.query<{miner:string;evidence:string},[string,number,number]>(
      "SELECT miner,evidence FROM spot_audit WHERE model=? AND epoch=? AND at_ms=? AND outcome='known_answer_failed' LIMIT 2"
    ).all(model,epoch,at);
    return rows.length===1 ? rows[0] : undefined;
  }
  close() { this.db.close(); }
}
