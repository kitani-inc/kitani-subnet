import type { SQL } from 'bun';

export type QualificationMiner = {
  model: string; hotkey: string; owner: string | null; zdr: boolean;
  completed: number;
  onlineBuckets: number[]; onlineSeconds: number; dayOnlineSeconds: number;
};
export type QualificationEvidence = {
  demand: {model: string; zdr: boolean; count: number}[];
  miners: QualificationMiner[];
};

const HOUR = 3_600_000;

/**
 * Hourly demand covers every route, even if the serving miner has disconnected.
 * The daily liveness window can start later than yesterday (e.g. registration).
 * Liveness is per hotkey/model, shared between tiers. Union buckets before
 * counting operator time so another key cannot multiply time online.
 */
export async function loadQualificationEvidence(
  sql: SQL, now: number, wallets: string[], livenessSeconds = 300,
  since: Record<string, string> = {}, epochMs?: number,
): Promise<QualificationEvidence> {
  if (!Number.isSafeInteger(livenessSeconds) || livenessSeconds < 1) throw new Error('Invalid liveness interval');
  const hour = new Date(now - HOUR), day = new Date(now - 24 * HOUR), end = new Date(now);
  const startEpoch = epochMs ? Math.floor(day.getTime() / epochMs) - 1 : 0;
  // app.finish records service before API settlement. Allow an extra hour
  // for clock/timing skew. Corrections keep the original funded_at and a
  // later occurred_at (reward-funding.sql), so the range nets reversals too.
  const fundingStart = new Date(now - 2 * HOUR);
  const windows = JSON.stringify(since);
  const {paid, checks} = await sql.begin(async tx => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    await tx`SET LOCAL statement_timeout = '10s'`;
    await tx`SET LOCAL work_mem = '32MB'`;
    // As in weeklyEvidence, drive the lookup from net funded job IDs. Most
    // served jobs can be unfunded, so avoid probing funding/jobs per request.
    // No user IDs or API keys leave the database.
    const paid = await tx`
      WITH funded AS MATERIALIZED (
        SELECT job_id FROM subnet_funding_events
        WHERE occurred_at>=${fundingStart} AND funded_at>=${fundingStart}
        GROUP BY job_id HAVING sum(delta)>0
      ), served AS MATERIALIZED (
        SELECT s.job_id,s.hotkey,s.model,coalesce(s.zdr,false) zdr FROM funded JOIN subnet_served s USING(job_id)
        WHERE s.created_at>=${hour} AND s.created_at<${end}
      )
      SELECT s.hotkey,s.model,s.zdr,count(*)::int completed
      FROM served s JOIN jobs j ON j.id=s.job_id JOIN api_keys k ON k.id=j.api_key_id
      WHERE j.status='completed' AND j.charged_cost_usd>0
        AND NOT EXISTS (SELECT 1 FROM subnet_customer_wallets w WHERE w.user_id=k.user_id
          AND w.wallet IN (SELECT jsonb_array_elements_text(${JSON.stringify(wallets)}::text::jsonb)))
      GROUP BY s.hotkey,s.model,s.zdr`;
    const checks = await tx`
      WITH live AS MATERIALIZED (
        SELECT hotkey,model,id,created_at,detail,floor(extract(epoch FROM created_at)/${livenessSeconds})::int bucket
        FROM subnet_checks WHERE epoch>=${startEpoch} AND created_at>=${day} AND created_at<${end}
          AND kind='liveness' AND ok
      ), latest AS (
        SELECT DISTINCT ON(hotkey) hotkey,detail FROM live ORDER BY hotkey,created_at DESC,id DESC
      ), limits AS (
        SELECT key,value::timestamptz since FROM jsonb_each_text(${windows}::text::jsonb)
      ), routes AS (
        -- Hub.liveness checks one verified model per session. Use those
        -- hotkey intervals across all its current, independently tested models.
        SELECT DISTINCT hotkey,model FROM live WHERE model IS NOT NULL
        UNION SELECT split_part(key,'|',1),split_part(key,'|',2) FROM limits
      ), counts AS (
        SELECT hotkey,r.model,jsonb_agg(DISTINCT bucket ORDER BY bucket) FILTER(WHERE created_at>=${hour}) buckets,
          count(DISTINCT bucket) FILTER(WHERE created_at>=coalesce(l.since,${day}))::int daily
        FROM routes r JOIN live USING(hotkey) LEFT JOIN limits l ON l.key=hotkey||'|'||r.model
        GROUP BY hotkey,r.model
      )
      SELECT latest.hotkey,c.model,c.buckets,c.daily,substring(detail from 'readiness_v1=([1-9A-HJ-NP-Za-km-z]{48}),') owner
      FROM latest LEFT JOIN counts c USING(hotkey)`;
    return {paid, checks};
  });

  const demand = new Map<string, QualificationEvidence['demand'][number]>();
  const owners = new Map<string, string | null>(), live = new Map<string, {buckets: number[]; daily: number}>();
  const pairs = new Map<string, {hotkey: string; model: string}>();
  const jobs = new Map<string, typeof paid[number]>();
  for (const row of checks) {
    owners.set(row.hotkey, row.owner);
    if (!row.model) continue;
    const key = row.hotkey + '|' + row.model;
    live.set(key, {buckets: row.buckets ?? [], daily: row.daily});
    pairs.set(key, {hotkey: row.hotkey, model: row.model});
  }
  for (const row of paid) {
    const key = row.hotkey + '|' + row.model;
    pairs.set(key, {hotkey: row.hotkey, model: row.model});
    jobs.set(key + '|' + row.zdr, row);
    const tier = row.model + '|' + row.zdr;
    const total = demand.get(tier) ?? {model: row.model, zdr: row.zdr, count: 0};
    total.count += row.completed;
    demand.set(tier, total);
  }
  for (const key of Object.keys(since)) {
    const [hotkey, model] = key.split('|');
    if (model && hotkey) pairs.set(key, {hotkey, model});
  }
  const miners: QualificationMiner[] = [];
  for (const [key, {model, hotkey}] of pairs) {
    const observation = live.get(key), onlineBuckets = observation?.buckets ?? [];
    for (const zdr of [false, true]) {
      const row = jobs.get(key + '|' + zdr);
      miners.push({
        model, hotkey, owner: owners.get(hotkey) ?? null, zdr, completed: row?.completed ?? 0,
        onlineBuckets, onlineSeconds: Math.min(3600, onlineBuckets.length * livenessSeconds),
        dayOnlineSeconds: Math.min(86400, (observation?.daily ?? 0) * livenessSeconds),
      });
    }
  }
  return {demand: [...demand.values()], miners};
}
