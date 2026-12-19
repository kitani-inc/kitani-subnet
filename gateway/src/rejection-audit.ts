import { Database } from 'bun:sqlite';

// Both columns are closed vocabularies. Never serialize an upstream error,
// request, parameter value, tool name, caller identifier or arbitrary key.
const parameters = new Set(['max_tokens','max_completion_tokens','top_logprobs','logprobs','temperature','top_p','top_k','min_p',
  'presence_penalty','frequency_penalty','repetition_penalty','reasoning_effort','tools','tool_choice','response_format',
  'structured_outputs','messages','stop','n','seed','stream_options','parallel_tool_calls','unknown']);
const reasons = new Set(['context_length','logprobs_limit','out_of_range','unsupported','invalid_schema','invalid_parameter','missing_required']);
export function rejectionDetail(reason:unknown, parameter:unknown) {
  return {
    reason: typeof reason==='string' && reasons.has(reason) ? reason : 'unknown',
    parameter: typeof parameter==='string' && parameters.has(parameter) ? parameter : 'unknown',
  };
}
export type Detail = ReturnType<typeof rejectionDetail>;
export type Rejection = Detail & {hotkey:string; source:'gateway'|'miner'|'unknown'};
export type Outcome = 'served'|'client_rejection'|'exhausted'|'interrupted'|'free';
export class RejectionAudit {
  private db:Database;
  constructor(path:string, private now=Date.now) {
    this.db=new Database(path,{create:true});
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=25;
      CREATE TABLE IF NOT EXISTS upstream_400 (
        id INTEGER PRIMARY KEY, minute_utc INTEGER NOT NULL, hotkey TEXT NOT NULL,
        source TEXT NOT NULL, reason TEXT NOT NULL, parameter TEXT NOT NULL, outcome TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS rejection_time ON upstream_400(minute_utc);
      CREATE INDEX IF NOT EXISTS rejection_miner ON upstream_400(hotkey,minute_utc);`);
    this.sweep();
  }
  sweep() {
    this.db.query('DELETE FROM upstream_400 WHERE minute_utc <= ?').run(Math.floor(this.now()/60000)-72*60);
  }
  record(row:Rejection, outcome:Outcome) {
    const {reason,parameter}=rejectionDetail(row.reason,row.parameter);
    const {lastInsertRowid}=this.db.query('INSERT INTO upstream_400(minute_utc,hotkey,source,reason,parameter,outcome) VALUES(?,?,?,?,?,?)')
      .run(Math.floor(this.now()/60000),row.hotkey,row.source,reason,parameter,outcome);
    if(Number(lastInsertRowid)>50000) this.db.query('DELETE FROM upstream_400 WHERE id<=?').run(Number(lastInsertRowid)-50000);
  }
  close() { this.db.close(); }
}
