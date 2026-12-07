import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { reviewCriteria, type PairCandidate, type RoundEvidence } from './pair-checks';
import { skippedEssay, type EssayResult, type EssayDirection } from './essay-audit';
import { CAPACITY_PILOT_VERSION } from './gpu-work-pilot';

type EssayJob = {id:string; setup:string; evidence:string; created_at:number; attempts:number};
type Review = {id:string; model:string; hotkeys:[string,string]; rounds:RoundEvidence[]; essay?:EssayResult};
type FollowUp = (pair:PairCandidate, setup:string) => Promise<EssayResult>;

function describeEssay(label:string, reading:EssayDirection) {
  const rates = [reading.before,reading.during,reading.after].map(w => w ? w.tps.toFixed(1) : 'n/a');
  return label + ' (' + reading.status + '): ' + rates.join(' / ') + ' output tok/s';
}

/** Private evidence only. No request bodies, IP addresses, identity documents or customer traffic. */
export class CapacityReviewQueue {
  private db: Database;
  private ownsDatabase: boolean;
  private sending = false;
  private timer: ReturnType<typeof setInterval>;
  private url: URL;

  constructor(webhook:string, store:string | Database, private post:typeof fetch = fetch) {
    try { this.url = new URL(webhook); } catch { throw Error('Invalid capacity review webhook configuration'); }
    if (this.url.origin !== 'https://discord.com' || this.url.username || this.url.password ||
        !/^\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(this.url.pathname) || this.url.search || this.url.hash)
      throw Error('Invalid capacity review webhook configuration');
    this.url.searchParams.set('wait','true');
    this.ownsDatabase = typeof store === 'string';
    this.db = typeof store === 'string' ? new Database(join(store,'capacity-reviews.sqlite'), {create:true}) : store;
    this.db.run('CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, evidence TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0)');
    this.db.run(`CREATE TABLE IF NOT EXISTS capacity_essay_jobs (
      id TEXT PRIMARY KEY, setup TEXT NOT NULL, evidence TEXT NOT NULL, created_at INTEGER NOT NULL,
      due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)`);
    this.timer = setInterval(()=>{void this.flush().catch(()=>console.warn('capacity_review_queue_unavailable'));},30_000);
    this.timer.unref();
  }

  enqueue(pair:PairCandidate, rounds:RoundEvidence[], setup:string) {
    if (rounds.length !== reviewCriteria.consecutive_rounds) throw Error('Capacity review requires three rounds');
    if (!setup) throw Error('Capacity review requires the measured setup');
    const id = randomUUID();
    const evidence = {id, status:'capacity_review', target_version:CAPACITY_PILOT_VERSION, model:pair.model, hotkeys:pair.keys,
      criteria:reviewCriteria,
      probe:{source:'gateway synthetic inference', max_tokens:192, timeout_seconds:20, customer_slots_reserved_per_key:1},
      units:{ratio:'joint throughput divided by sum of solo throughputs', retained_rates:'joint divided by solo, in hotkey order',
        first_content_ms:'time to first content in milliseconds', decode_ms_per_token:'milliseconds per subsequent output token',
        essay:'output tokens per second in the same target stream before, during and after peer decode; missing windows have no rate'},
      interpretation:'Repeated shared contention. Independent hosts with common bottlenecks can also slow down together. Human review required.',
      rounds};
    const now = Date.now();
    this.db.query('INSERT INTO capacity_essay_jobs(id,setup,evidence,created_at,due) VALUES(?,?,?,?,?)')
      .run(id,setup,JSON.stringify(evidence),now,now);
    return id;
  }

  // The short checks and this job are committed in the same SQLite transaction by PairChecks.
  // A lease outlives the 55s audit. Restarting a gateway or retrying Discord cannot loop a live test.
  async followUp(run:FollowUp, now = Date.now()) {
    const row = this.db.query<EssayJob,[number,number]>(`UPDATE capacity_essay_jobs SET due=?, attempts=attempts+1
      WHERE id=(SELECT id FROM capacity_essay_jobs WHERE due<=? ORDER BY due,rowid LIMIT 1)
      RETURNING id,setup,evidence,created_at,attempts`).get(now+120_000,now);
    if (!row) return false;
    const evidence:Review = JSON.parse(row.evidence);
    let essay:EssayResult;
    if (now-row.created_at >= 2*3600_000 || row.attempts > 2) {
      essay = skippedEssay(evidence.hotkeys,'follow_up_expired_or_interrupted');
    } else {
      try {
        essay = await run({keys:evidence.hotkeys,model:evidence.model},row.setup);
      } catch {
        essay = skippedEssay(evidence.hotkeys,'gateway_check_unavailable');
      }
      // Only retry when no synthetic stream ran. Keep partial or interrupted measurements for the reviewer.
      if (row.attempts === 1 && [essay.forward,essay.reverse].every(d => !d.streams &&
          ['routes_busy','routes_not_ready','gateway_check_unavailable'].includes(d.status))) {
        this.db.query('UPDATE capacity_essay_jobs SET due=? WHERE id=? AND attempts=?').run(now+900_000,row.id,row.attempts);
        return true;
      }
    }
    this.db.transaction(() => {
      const claimed = this.db.query('DELETE FROM capacity_essay_jobs WHERE id=? AND attempts=?').run(row.id,row.attempts);
      if (claimed.changes) this.db.query('INSERT INTO pending(id,evidence) VALUES(?,?)')
        .run(row.id,JSON.stringify({...evidence,essay},null,2));
    })();
    return true;
  }

  async flush() {
    if (this.sending) return;
    this.sending = true;
    try {
      const row = this.db.query<{id:string; evidence:string; attempts:number},[number]>(
        'SELECT id,evidence,attempts FROM pending WHERE retry_at <= ? ORDER BY rowid LIMIT 1').get(Date.now());
      if (!row) return;
      let delay = Math.min(3600, 30 * 2 ** Math.min(row.attempts,7));
      try {
        const evidence = JSON.parse(row.evidence) as Review;
        const rates = evidence.rounds.map(round => Math.round(round.ratio! * 100) + '%').join(', ');
        const followUp = evidence.essay ? '\nEssay before / during / after peer decode\n' +
          describeEssay('A with B',evidence.essay.forward) + '\n' + describeEssay('B with A',evidence.essay.reverse) :
          '\nEssay unavailable (report queued before automatic follow-ups).';
        const form = new FormData();
        form.set('payload_json',JSON.stringify({content:'SN132 capacity review · '+row.id+
          '\nModel: ' + evidence.model + '\nCombined throughput retained across three rounds: ' + rates +
          followUp + '\nReview the attached measurements. Shared capacity is unconfirmed.',allowed_mentions:{parse:[]}}));
        form.set('files[0]', new Blob([row.evidence], {type:'application/json'}),'capacity-review-'+row.id+'.json');
        const response = await this.post(this.url,{method:'POST',body:form,redirect:'error',signal:AbortSignal.timeout(8000)});
        if (response.ok) {
          this.db.query('DELETE FROM pending WHERE id=?').run(row.id);
          console.info(JSON.stringify({event:'capacity_review_delivered',id:row.id}));
          return;
        }
        if (response.status === 429) {
          const seconds = Number(response.headers.get('retry-after'));
          if (Number.isFinite(seconds)) delay = Math.max(delay,seconds);
        }
      } catch { /* A transient transport error keeps the same report ID for retry. */ }
      this.db.query('UPDATE pending SET attempts=attempts+1,retry_at=? WHERE id=?').run(Date.now()+1000*delay,row.id);
      console.warn(JSON.stringify({event:'capacity_review_delivery_pending',id:row.id}));
    } finally { this.sending = false; }
  }

  close() { clearInterval(this.timer); if (this.ownsDatabase) this.db.close(); }
}
