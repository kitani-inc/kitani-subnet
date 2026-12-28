import { lockedSeats, reviewedVacancies, type VacancySeat } from './seat-protection';
import { applyVerificationReviews, rosterReviewIds } from './spot-vesting';
import { POLICY_START, STABLE } from './rollout';
import { DS1214, validHardware } from './deepseek1214';
import { DS_LAUNCH, inLaunch, launchInfo, launchStart } from './deepseek-launch';
import {dispatchRule} from './route-health';
import { readFileSync } from 'node:fs';
import { QualificationController, type RecoveryTicket } from './qualification-controller';
import { loadQualificationEvidence } from './qualification-evidence';

import type { SQL } from 'bun';
import { isBlockedMiner } from './miner-bans';
import {
  rolloverBudget, ROLLOVER_BURN_FROM, splitRollover, V2, V2_POLICY, MODEL_SPECS, TIERS, beatingNow, cleanStreak, compareCandidates, epochsFor, rankKey, groupKey, planRosterV2, retainsLowDemandSeat, publicRosterV2,
  type V2Member, personOf, unitsOf, eligibleFor, qualification, requestMinimum, advanceChallenges, sizeTargets, validateV2,
  type Demand, type Tier, type TierTarget, type V2Candidate, type V2Roster, unitsFor,
} from './emissions-v2';
import { CLASS_UNITS, LOAD, ceilingUnits, hardwareKey, provenAt, type Proven } from './load-test';

const DAY_MS = 86_400_000, WEEK_MS = 7 * DAY_MS;
type Live = {version?:string|null;hotkey: string; owner: string; models: readonly string[]};
/** Public load-test evidence: proven concurrency, units, GPU-class ceiling and the last test time. The next test time is never shown. */
const loadTestOf = (c: V2Candidate) => ({model: c.model, proven_concurrency: c.provenSlots, units: unitsFor(c.model, c.provenSlots, c.ceilingUnits),
  ceiling_units: c.ceilingUnits, last_test_at: c.loadTestedAt ?? null, note: c.loadTestReason ?? null});
const exists = async (sql: SQL, table: string) => !!(await sql`SELECT to_regclass(${table}) IS NOT NULL AS ok`)[0]?.ok;

export async function readRosterV2(sql: SQL, epoch: number, epochMs: number): Promise<V2Roster | undefined> {
  const [row] = await sql`SELECT plan FROM subnet_paid_rosters WHERE epoch=${epoch} AND published_at<${new Date(epoch * epochMs)}`;
  const plan = row?.plan as V2Roster | undefined;
  if (!plan || plan.policy !== V2_POLICY) return undefined;
  if (plan.epoch !== epoch) throw Error('invalid_paid_roster_epoch');
  return validateV2(plan);
}

/** The epoch's own assignment, else the latest earlier v2 assignment (a missed publication keeps the previous one). */
export async function rosterForEpoch(sql: SQL, epoch: number, epochMs: number, from: number): Promise<V2Roster | undefined> {
  const own = await readRosterV2(sql, epoch, epochMs);
  if (own) return own;
  const [row] = await sql`SELECT plan FROM subnet_paid_rosters WHERE epoch<${epoch} AND epoch>=${from} AND plan->>'policy'=${V2_POLICY}
    AND published_at<to_timestamp(epoch::float8*${epochMs}/1000) ORDER BY epoch DESC LIMIT 1`;
  return row ? validateV2(row.plan as V2Roster) : undefined;
}

// Only the operator can write this mount. Bind each review to its epoch and original probe.
function restartReviews(): {epoch:number; checkIds:string[]} | undefined {
  try {
    const data=JSON.parse(readFileSync('/run/kitani-capacity/liveness-reviews.json','utf8'));
    if (Number.isSafeInteger(data.epoch) && Array.isArray(data.checkIds) && data.checkIds.length<=256 &&
        data.checkIds.every((id:unknown)=>typeof id==='string' && /^[1-9][0-9]{0,17}$/.test(id))) return data;
  } catch(e:any) { if(e?.code==='ENOENT') return; }
  console.warn('invalid_liveness_reviews');
}

/** Newest first, with gaps preserved. Reviewed gates affect vesting without altering signed epochs. */
export async function readVestingHistory(sql: SQL, epoch: number, lookback: number, review=restartReviews(), reviewedIds?:Set<string>) {
  const start = epoch - lookback;
  const signed = new Map<number, Record<string, {uptime: number; gated: boolean}>>();
  for (const r of await sql`SELECT epoch,payload FROM subnet_epochs WHERE epoch>=${start} AND epoch<${epoch}`)
    signed.set(Number(r.epoch), JSON.parse(String(r.payload)).stats ?? {});
  if (review && signed.has(review.epoch)) {
    // Only bridge a narrow liveness shortfall for a clean, repeatedly readmitted miner.
    // Never clear a gate, invent a missing epoch, or change earned capacity or ranking.
    const reviewed=await sql`SELECT a.epoch,a.hotkey FROM subnet_checks a
      JOIN subnet_checks c ON c.epoch=a.epoch AND c.hotkey=a.hotkey
      WHERE a.id IN (SELECT value::bigint FROM jsonb_array_elements_text(${JSON.stringify(review.checkIds)}::text::jsonb))
        AND a.epoch=${review.epoch}
        AND a.kind='liveness' AND a.ok AND a.epoch>=${start} AND a.epoch<${epoch}
      GROUP BY a.epoch,a.hotkey
      HAVING bool_and(c.ok) AND count(DISTINCT c.id) FILTER(WHERE c.kind='liveness')>=9
        AND count(DISTINCT c.id) FILTER(WHERE c.kind='verify' AND c.detail LIKE 'admission:%')>=2`;
    for (const row of reviewed) {
      const stat=signed.get(Number(row.epoch))?.[row.hotkey];
      if (stat && !stat.gated && stat.uptime>=.75 && stat.uptime<V2.outageUptime) stat.uptime=V2.outageUptime;
    }
  }
  const ids=await applyVerificationReviews(sql,start,epoch,signed);
  if(reviewedIds) for(const id of ids) reviewedIds.add(id);
  return Array.from({length: lookback}, (_, i) => signed.get(epoch - 1 - i) ?? null);
}

/**
 * Coldkey -> one person (one Sumsub identity). Uses the gateway's subnet_verified_persons map, then the
 * enrollment's Sumsub applicant if the provider schema exposes one; otherwise the coldkey stands alone.
 */
export async function personMap(sql: SQL): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (await exists(sql, 'provider_sumsub_enrollments')) {
    const rows = await sql`SELECT coldkey, coalesce(to_jsonb(e)->>'person_id', to_jsonb(e)->>'applicant_id') person
      FROM provider_sumsub_enrollments e WHERE environment='production' AND status='approved'`;
    for (const r of rows) if (r.person) out.set(String(r.coldkey), 'sumsub:' + r.person);
  }
  if (await exists(sql, 'subnet_verified_persons'))
    for (const r of await sql`SELECT coldkey, person FROM subnet_verified_persons`) out.set(String(r.coldkey), 'sumsub:' + r.person);
  return out;
}

/** Wallets of registered or recently observed miners: their customers never count as demand or evidence. */
async function minerWallets(sql: SQL, live: readonly Live[], now: number) {
  const past = await sql`SELECT DISTINCT substring(detail from 'readiness_v1=([1-9A-HJ-NP-Za-km-z]{48}),') owner,hotkey FROM subnet_checks
    WHERE kind='liveness' AND created_at>=${new Date(now - 30 * DAY_MS)}`;
  const registered = await sql`SELECT coldkey FROM subnet_zdr_coldkeys`;
  return [...new Set([...live.flatMap(m => [m.hotkey, m.owner]), ...past.flatMap((m: any) => [m.hotkey, m.owner].filter(Boolean)), ...registered.map((m: any) => m.coldkey)])];
}

const linkedFilter = (sql: SQL, wallets: string[]) => sql`NOT EXISTS(SELECT 1 FROM subnet_customer_wallets w WHERE w.user_id=k.user_id
  AND w.wallet IN(SELECT jsonb_array_elements_text(${JSON.stringify(wallets)}::text::jsonb)))`;
// Scan funded, non-miner-linked activity once per refresh. Only aggregates leave
// Postgres. The per-model start includes registration and any proven carry-over.
type EvidenceWindow = {hotkey: string; model: string; since: Date};
export async function weeklyEvidence(sql: SQL, now: number, wallets: string[], windows: EvidenceWindow[]) {
  const from = new Date(now - WEEK_MS), end = new Date(now);
  const rows = await sql`WITH funded_jobs AS MATERIALIZED (
      SELECT job_id FROM subnet_funding_events GROUP BY job_id HAVING sum(delta)>0
    ), served AS MATERIALIZED (
      SELECT s.job_id,s.hotkey,s.created_at,s.model,coalesce(s.zdr,false) zdr,s.normalized_ttft_ms ttft,s.region
      FROM subnet_served s JOIN funded_jobs USING(job_id) WHERE s.created_at>=${from}
    ), paid AS MATERIALIZED (
      SELECT s.job_id,s.hotkey,s.model,s.zdr,s.created_at,s.ttft,s.region,j.status,k.user_id,
        coalesce(nullif(j.claimed_at,''),j.created_at)::timestamptz started,nullif(j.completed_at,'')::timestamptz ended
      FROM served s JOIN jobs j ON j.id=s.job_id JOIN api_keys k ON k.id=j.api_key_id
      WHERE j.charged_cost_usd>0 AND ${linkedFilter(sql, wallets)}
    ), j AS MATERIALIZED (
      SELECT p.* FROM paid p JOIN jsonb_to_recordset(${JSON.stringify(windows)}::text::jsonb)
        AS w(hotkey text,model text,since timestamptz) USING(hotkey,model) WHERE p.created_at>=w.since
    ), by_customer AS (
      SELECT hotkey,model,user_id,count(*)::int n FROM j
      WHERE status='completed' AND created_at>=${new Date(now-DAY_MS)}
      GROUP BY hotkey,model,user_id
    ), daily AS (
      SELECT hotkey,model,sum(n)::int day_completed,count(user_id)::int customers,max(n) largest
      FROM by_customer GROUP BY hotkey,model
    ), stats AS (
      SELECT hotkey,model,max(created_at) FILTER(WHERE status='completed') last_completed,
        count(*)::int attempts,count(*) FILTER(WHERE status='completed')::int requests,count(*) FILTER(WHERE status='completed')::float8/count(*) success,
        percentile_cont(.95) WITHIN GROUP(ORDER BY extract(epoch FROM ended-started)) p95,
        count(ttft) FILTER(WHERE region='US')::int us_n,
        percentile_cont(.95) WITHIN GROUP(ORDER BY ttft) FILTER(WHERE region='US') us_p95,
        percentile_cont(.5) WITHIN GROUP(ORDER BY ttft) FILTER(WHERE region='US') us_p50,
        count(ttft)::int all_n,percentile_cont(.95) WITHIN GROUP(ORDER BY ttft) all_p95,percentile_cont(.5) WITHIN GROUP(ORDER BY ttft) all_p50
      FROM j GROUP BY hotkey,model
    ), recent AS (
      -- Only sort histories that miss the completion bar. Reuse the exact funded evidence window.
      SELECT hotkey,model,percentile_cont(.95) WITHIN GROUP(ORDER BY extract(epoch FROM ended-started)) recent_p95
      FROM (
        SELECT hotkey,model,j.started,j.ended,j.status,
          row_number() OVER (PARTITION BY hotkey,model ORDER BY j.created_at DESC,j.job_id DESC) rn
        FROM j JOIN stats USING(hotkey,model)
        WHERE stats.p95 > ${V2.completionBarSeconds} AND stats.requests >= CASE WHEN model=${DS1214} THEN ${DS_LAUNCH.minRequests}::int ELSE ${V2.minRequests}::int END
      ) ranked WHERE rn <= ${V2.recoverySampleSize}
      GROUP BY hotkey,model
      HAVING count(*) FILTER(WHERE status='completed' AND ended>started) = ${V2.recoverySampleSize}
    ), ev AS (
      SELECT hotkey,model,started at,1 d FROM j WHERE ended>started AND status='completed'
      UNION ALL SELECT hotkey,model,ended,-1 FROM j WHERE ended>started AND status='completed'
    ), busy AS (
      SELECT hotkey,model,at,sum(sum(d)) OVER(PARTITION BY hotkey,model ORDER BY at) active FROM ev GROUP BY hotkey,model,at
    ), peaks AS (SELECT hotkey,model,max(active)::int peak FROM busy GROUP BY hotkey,model),
    spans AS MATERIALIZED (
      SELECT model,zdr,greatest(started,${from}::timestamptz) a,least(ended,${end}::timestamptz) b
      FROM paid WHERE status='completed' AND ended>started AND ended>${from} AND started<${end}
    ), events AS (
      SELECT model,zdr,a at,1 d FROM spans UNION ALL SELECT model,zdr,b,-1 FROM spans
    ), levels AS (
      SELECT model,zdr,sum(sum(d)) OVER w active,lead(at) OVER w - at duration
      FROM events GROUP BY model,zdr,at WINDOW w AS (PARTITION BY model,zdr ORDER BY at)
    ), durations AS (
      SELECT model,zdr,active,sum(duration) duration FROM levels WHERE active>0 GROUP BY model,zdr,active
    ), distribution AS (
      SELECT model,zdr,active,sum(duration) OVER (PARTITION BY model,zdr ORDER BY active DESC) above FROM durations
    ), demand AS (
      SELECT model,zdr,max(active)::int peak,coalesce(max(active) FILTER(WHERE above>interval '7 days' * 0.01),0)::int p99
      FROM distribution GROUP BY model,zdr
    )
    SELECT 'evidence' kind,to_jsonb(e) data FROM (SELECT stats.*,recent.recent_p95,peaks.peak,daily.day_completed,daily.customers,daily.largest FROM stats LEFT JOIN recent USING(hotkey,model) LEFT JOIN peaks USING(hotkey,model) LEFT JOIN daily USING(hotkey,model)) e
    UNION ALL SELECT 'demand',to_jsonb(demand) FROM demand`;
  const evidence = new Map<string, any>(), measured = new Map<string, {p99:number; peak:number}>();
  for (const {kind,data} of rows) {
    if (kind === 'evidence') evidence.set(data.hotkey + '|' + data.model, data);
    else measured.set(groupKey(data.model, data.zdr ? 'zdr' : 'open'), data);
  }
  const demand: Demand[] = TIERS.flatMap(tier => MODEL_SPECS.map(({model}) => {
    const d = measured.get(groupKey(model, tier));
    return {model, tier, peak: d?.peak ?? 0, p99: d?.p99 ?? 0};
  }));
  const ds = measured.get(groupKey(DS1214,'open'));
  if (ds) demand.push({model: DS1214,tier: 'open',peak: ds.peak,p99: ds.p99});
  return {evidence, demand};
}

export async function tierDemand(sql: SQL, now: number, wallets: string[]): Promise<Demand[]> {
  return (await weeklyEvidence(sql, now, wallets, [])).demand;
}

/** Sorted GPU classes of an SSH result, or null when any GPU's class is unknown. */
export function classKey(gpus: unknown): string | null {
  const list = Array.isArray(gpus) ? gpus.map((g: any) => g?.class ?? null) : [];
  return list.length && list.every(c => typeof c === 'string' && c) ? [...list].sort().join(',') : null;
}

/**
 * Start of the unbroken run of passing SSH results on the same GPU classes that ends at the registration, or
 * undefined when the last result before the registration was on different hardware. `history` is oldest first.
 */
export function sameClassSince(history: readonly {at: number; classes: string | null}[], classes: string): number | undefined {
  let start: number | undefined;
  for (const h of history) start = h.classes === classes ? start ?? h.at : undefined;
  return start;
}

/**
 * Evidence carry-over after a re-registration on the same GPU classes. Rented GPUs are often reclaimed, so a
 * miner that moves to identical hardware keeps the requests counted since its same-class run began, but only
 * for a model whose first load test on the new hardware passes at or above the level last proven before the
 * move (`prior`, per model). A different class starts again from the registration, as before.
 */
export async function carriedEvidence(sql: SQL, hotkey: string, gpus: unknown, regAt: number, now: number):
  Promise<{since: number; prior: Map<string, number>} | undefined> {
  const classes = classKey(gpus);
  if (!classes || regAt <= now - WEEK_MS) return undefined;
  const history = await sql`SELECT checked_at,gpus FROM subnet_hardware_results WHERE hotkey=${hotkey} AND mode='active' AND ok
    AND checked_at>=${new Date(now - WEEK_MS)} AND checked_at<${new Date(regAt)} ORDER BY checked_at`;
  const since = sameClassSince(history.map((h: any) => ({at: new Date(h.checked_at).getTime(), classes: classKey(h.gpus)})), classes);
  if (since === undefined) return undefined;
  const prior = await exists(sql, 'subnet_load_tests') ? await sql`SELECT DISTINCT ON (model) model,proven FROM subnet_load_tests
    WHERE hotkey=${hotkey} AND conclusive AND tested_at>=${new Date(since)} AND tested_at<${new Date(regAt)} ORDER BY model,tested_at DESC` : [];
  return {since, prior: new Map(prior.map((r: any) => [r.model, Number(r.proven)]))};
}

// Cap additional unpaid skips at 2% after paid skips, retaining at least 24 opportunities or a quarter of all rounds
// (or the entire history if shorter). Historical unannotated misses still count.
export async function gpuWorkRate(sql:SQL, hotkey:string, now:number):Promise<number> {
  const [row] = await sql`SELECT hits::float8 / nullif(greatest(floor_n, base - least(unpaid_skips, base/50)),0) AS rate
    FROM (SELECT count(*) FILTER(WHERE hit) AS hits,
      least(greatest(24,(count(*)+3)/4),count(*)) AS floor_n,
      count(*) FILTER(WHERE hit OR NOT paid) AS base,
      count(*) FILTER(WHERE NOT hit AND NOT paid AND unpaid) AS unpaid_skips
      FROM (SELECT jsonb_exists(coalesce(rates->'rates',rates),${hotkey}) AS hit,
        coalesce(jsonb_exists(rates->'paid_busy_v1',${hotkey}),false) AS paid,
        coalesce(jsonb_exists(rates->'unpaid_busy_v1',${hotkey}),false) AS unpaid
        FROM subnet_capacity_rounds WHERE observed_at>=${new Date(now-WEEK_MS)} AND observed_at<=${new Date(now)}) samples
    ) totals`;
  return Number(row?.rate ?? 0);
}

/**
 * Pass/fail checks and ranking evidence for live miners. Metadata only: no prompt, response, key, IP or email.
 * Open positions need no identity verification. ZDR positions need production Sumsub and a signed agreement.
 */
export async function rosterCandidatesV2(sql: SQL, live: readonly Live[], now: number, progress: Map<string, string>,
  o: {awaitingProbe?: Set<string>; completedOnly?:boolean; demand?: Demand[]; livenessSeconds: number; persons?: ReadonlyMap<string, string>; wallets?: string[]; ceilings?: Readonly<Record<string, number>>}): Promise<V2Candidate[]> {
  const miners = live.filter(m => !isBlockedMiner(m.hotkey, m.owner));
  if (!miners.length && !o.demand) return [];
  // Bind preferences to the registered owner so a transfer cannot inherit them.
  const preferences = await sql`SELECT hotkey,coldkey FROM subnet_roster_preferences
    WHERE preference='open' AND hotkey=ANY(string_to_array(${miners.map(m=>m.hotkey).join(',')}, ','))`;
  const openKeys = new Set(preferences.map((r:{coldkey:string;hotkey:string}) => r.coldkey+'|'+r.hotkey));
  const wallets = o.wallets ?? await minerWallets(sql, live, now);
  const rounds = await exists(sql, 'subnet_capacity_rounds');
  const hasEnrollments = await exists(sql, 'provider_sumsub_enrollments');
  const hasTests = await exists(sql, 'subnet_load_tests');
  const proven: Map<string, Proven> = hasTests ? await provenAt(sql, now + 1) : new Map();
  const attempts = new Map<string,{hardware:string; tested_at:Date; reason:string; partial:boolean}>();
  if (hasTests) {
    for (const r of await sql`SELECT DISTINCT ON (hotkey,model) hotkey,model,hardware,tested_at,reason,
      (NOT conclusive AND reason='verified_lower_level' AND output_check='pass' AND proven>=2) partial
      FROM subnet_load_tests WHERE tested_at>=${new Date(now-3600000)} AND tested_at<=${new Date(now)}
      ORDER BY hotkey,model,tested_at DESC,id DESC`)
      attempts.set(r.hotkey+'|'+r.model, {hardware:r.hardware,tested_at:r.tested_at,reason:r.reason,partial:r.partial});
  }
  const reviewed=await rosterReviewIds(sql,now);
  // Use the scheduler's UTC slot boundaries for the entire refresh. A late
  // completion in this slot cannot compete with a probe expiring last week.
  const slotMs = o.livenessSeconds * 1000;
  if (!Number.isSafeInteger(o.livenessSeconds) || slotMs < 1000 || slotMs > WEEK_MS)
    throw new Error('Invalid liveness interval');
  const expected = Math.floor(WEEK_MS / slotMs);
  const end = Math.floor(now / slotMs) * slotMs;
  const uptimeStart = new Date(end - expected * slotMs), uptimeEnd = new Date(end);
  const windows: EvidenceWindow[] = [];
  const build: ((e: any) => V2Candidate)[] = [];
  for (const miner of miners) {
    progress.set(miner.hotkey, 'Check your latest liveness observation and SSH hardware result in the provider portal.');
    const [row] = await sql`SELECT r.registered_at,h.ok,h.checked_at,h.gpus,
      EXISTS(SELECT 1 FROM subnet_checks l WHERE l.hotkey=${miner.hotkey} AND l.kind='liveness' AND l.ok AND l.created_at>=${new Date(now - 15 * 60_000)}
        AND l.created_at<=${new Date(now)}) live,
      (SELECT CASE WHEN coalesce(bool_or(c.kind<>'verifier' OR c.detail IS DISTINCT FROM 'known_answer_failed'),false)
        OR count(*) FILTER (WHERE c.kind='verifier' AND c.detail='known_answer_failed')>=2
        THEN CASE
          WHEN bool_or(c.kind='hardware') THEN 'hardware check'
          WHEN bool_or(c.kind='spot') THEN 'response spot check'
          WHEN bool_or(c.kind='verify') THEN 'model recheck'
          WHEN bool_or(c.kind='verifier' AND c.detail IS DISTINCT FROM 'known_answer_failed') THEN 'verifier check'
          WHEN count(*) FILTER(WHERE c.kind='verifier' AND c.detail='known_answer_failed')>=2 THEN 'repeated verifier control failures'
          ELSE 'other check' END END
        FROM subnet_checks c WHERE c.hotkey=${miner.hotkey} AND NOT c.ok AND c.kind NOT IN('liveness','admission')
          AND coalesce(c.detail,'') NOT LIKE 'admission:%' AND c.created_at>=${new Date(now - DAY_MS)}
          -- A successful active check on the replacement registration resolves only old SSH connectivity failures.
          AND NOT (c.kind='hardware' AND c.detail IS NOT DISTINCT FROM 'hardware:ssh_failed'
            AND c.created_at < r.registered_at AND h.ok IS TRUE AND h.checked_at >= r.registered_at)
          AND NOT (c.kind='hardware' AND c.detail IS NOT DISTINCT FROM 'hardware:gpu_claimed_by_another_hotkey' AND h.ok AND h.checked_at > c.created_at)
          AND c.id NOT IN (SELECT value::bigint FROM jsonb_array_elements_text(${reviewed}::text::jsonb))
          AND NOT EXISTS (SELECT 1 FROM subnet_verifier_reviews r WHERE r.check_id=c.id AND c.kind='verifier' AND c.detail='disagreed_with_majority')) recent_failure,
      (SELECT count(*)::int FROM (
        SELECT 1 FROM subnet_checks l
        WHERE l.hotkey=${miner.hotkey} AND l.kind='liveness'
          AND l.created_at>=${uptimeStart} AND l.created_at<${uptimeEnd}
        GROUP BY floor(extract(epoch FROM l.created_at) / ${o.livenessSeconds}::int)
        HAVING bool_and(l.ok) -- no extra credit for duplicates or a retry after failure
      ) passed_slots) up,
      (SELECT count(*) FILTER(WHERE x.ok)::float8/nullif(count(*),0) FROM subnet_hardware_results x WHERE x.hotkey=${miner.hotkey} AND x.mode='active' AND x.checked_at>=${new Date(now - WEEK_MS)}) ssh,
      (SELECT floor(extract(epoch FROM ${new Date(now)}::timestamptz-min(x.checked_at))/86400)::int FROM subnet_hardware_results x WHERE x.hotkey=${miner.hotkey} AND x.mode='active' AND x.ok) ssh_days,
      EXISTS(SELECT 1 FROM subnet_signed_operator_agreements a WHERE a.coldkey=${miner.owner} AND a.signed_at<=${new Date(now)}) agreement
      FROM (SELECT 1) one LEFT JOIN subnet_hardware_hosts r ON r.hotkey=${miner.hotkey}
      LEFT JOIN LATERAL (SELECT ok,checked_at,gpus FROM subnet_hardware_results WHERE hotkey=${miner.hotkey} AND mode='active' ORDER BY checked_at DESC LIMIT 1) h ON true`;
    const reason = !row?.registered_at ? 'Register your SSH hardware check.' :
      !row.ok || new Date(row.checked_at).getTime() < Math.max(now - DAY_MS, new Date(row.registered_at).getTime()) ? 'A fresh passing SSH check (within 24 hours) is required for your current registration.' :
      !row.live ? 'Waiting for a successful liveness check.' :
      row.recent_failure ? 'Review the failed verification in the last 24 hours (' + row.recent_failure + ').' : undefined;
    if (reason) {
      if (o.awaitingProbe && row?.registered_at && row.ok && !row.live && !row.recent_failure &&
          new Date(row.checked_at).getTime() >= Math.max(now-DAY_MS,new Date(row.registered_at).getTime()))
        o.awaitingProbe.add(miner.hotkey);
      progress.set(miner.hotkey, reason); continue;
    }
    const gpus = (Array.isArray(row.gpus) ? row.gpus : []).map((g: any) => String(g.uuid));
    if (!gpus.length) continue;
    const [claims] = await sql`SELECT count(*)::int AS n FROM subnet_gpu_claims WHERE hotkey=${miner.hotkey}
      AND uuid IN(SELECT jsonb_array_elements_text(${JSON.stringify(gpus)}::text::jsonb)) AND last_seen>=${new Date(now - DAY_MS)}`;
    if (claims.n !== gpus.length) { progress.set(miner.hotkey, 'Refresh your GPU claims and run the SSH check again.'); continue; }
    const hwKey = hardwareKey(row.registered_at, gpus);
    const ceiling = ceilingUnits((row.gpus as any[]).map(g => g?.class ?? null), o.ceilings ?? CLASS_UNITS);
    // KYC alone does not enable a hotkey. Only plan future ZDR seats on routes
    // with matching owner consent. Dispatch still rechecks live approvals.
    const [identity] = hasEnrollments ? await sql`SELECT EXISTS(
        SELECT 1 FROM subnet_zdr_providers p WHERE p.hotkey=${miner.hotkey} AND p.coldkey=c.coldkey
          AND p.enabled AND NOT p.operator_blocked
      ) AS routing_enabled FROM subnet_zdr_coldkeys c WHERE c.coldkey=${miner.owner} AND c.status='verified'
      AND c.verified_at<=${new Date(now)} AND NOT public.kitani_coldkey_blocked(c.coldkey)
      AND EXISTS(SELECT 1 FROM subnet_signed_operator_agreements a WHERE a.coldkey=c.coldkey AND a.signed_at<=${new Date(now)})
      AND c.verification_method='sumsub' AND c.verification_source='sumsub:production'
      AND EXISTS(SELECT 1 FROM provider_sumsub_enrollments e WHERE e.coldkey=c.coldkey AND e.environment='production' AND e.status='approved')` : [];
    const [enrolled] = hasEnrollments ? await sql`SELECT bool_or(status='approved' AND environment='production') approved FROM provider_sumsub_enrollments WHERE coldkey=${miner.owner}` : [];
    const kyc: V2Candidate['kyc'] = identity || enrolled?.approved ? 'verified' : enrolled?.approved === false ? 'pending' : 'none';
    const work = rounds ? await gpuWorkRate(sql,miner.hotkey,now) : 0;
    // Evidence counts from the current registration. A move to the same GPU class can keep the earlier evidence (see carriedEvidence).
    const regAt = new Date(row.registered_at).getTime();
    const carry = await carriedEvidence(sql, miner.hotkey, row.gpus, regAt, now);
    const regSince = new Date(Math.max(now - WEEK_MS, regAt));
    // Keep the pre-move evidence only for models whose load test on the new hardware passed at or above the previous proven level.
    const keeps = (model: string) => {
      const test = proven.get(`${miner.hotkey}|${model}`);
      return !!carry && !!test && test.hardware === hwKey && test.testedAt >= regAt && test.proven >= Math.max(1, carry.prior.get(model) ?? 0);
    };
    const carriedSince = carry && miner.models.some(keeps) ? new Date(Math.max(now - WEEK_MS, carry.since)) : undefined;

    const zdr = identity?.routing_enabled === true;
    const openOnly = openKeys.has(miner.owner+'|'+miner.hotkey);
    progress.set(miner.hotkey, openOnly ? 'Open only selected for future paid rosters.' : zdr ? 'Eligible for ZDR and open positions.' :
      identity ? 'Eligible for open positions. ZDR positions require active ZDR routing on this hotkey.' : 'Eligible for open positions. ZDR positions need Sumsub verification and the signed operator agreement.');
    for (const model of new Set(miner.models)) {
      if (model === DS1214) {
        if (!validHardware(row.gpus)) continue;
        progress.set(miner.hotkey, 'DeepSeek uses the Open tier. Capacity requires a passing gateway load test.');
      } else if (!MODEL_SPECS.some(t => t.model === model)) continue;
      const kept = !!carriedSince && keeps(model);
      windows.push({hotkey: miner.hotkey, model, since: kept ? carriedSince! : regSince});
      build.push(e => {
        const us = Number(e?.us_n ?? 0) >= V2.minTimedSamples, all = Number(e?.all_n ?? 0) >= V2.minTimedSamples;
        // Load-test evidence for the current hardware only. A test older than 72 hours counts only up to what customers confirmed.
        const test = proven.get(`${miner.hotkey}|${model}`), peak = Number(e?.peak ?? 0);
        const current = test && test.hardware === hwKey ? test : undefined;
        const attempt = attempts.get(miner.hotkey+'|'+model);
        const recent = !current && attempt?.hardware===hwKey ? attempt : undefined;
        const provenSlots = !current ? 0 : now - current.testedAt <= LOAD.freshMs ? current.proven : Math.min(current.proven, peak);
        return {hotkey: miner.hotkey, owner: miner.owner, person: o.persons?.get(miner.owner), model, gpus, openOnly, zdr: model !== DS1214 && zdr,
          freshLoadPass: !!current && !current.legacyMismatch && current.proven > 0 &&
            current.testedAt <= now && now - current.testedAt <= LOAD.freshMs,
          provenSlots, ceilingUnits: current ? Math.min(current.ceiling, ceiling) : ceiling, trialOnly:!!recent?.partial,
          loadTestedAt: current ? new Date(current.testedAt).toISOString() : recent ? new Date(recent.tested_at).toISOString() : null,
          loadTestReason: recent ? (recent.partial ? 'Lower level verified for trial traffic only. Capacity retest pending.' :
            'Inconclusive test ('+(recent.reason ?? 'missing evidence')+'). Automatic retry pending.') : test && !current ? 'Hardware changed since the last load test.' : current?.legacyMismatch ? 'Previous output mismatch awaits a corroborated re-test.' : current?.reason ?? null,
          dayCompleted:Number(e?.day_completed ?? 0), concentrated:Number(e?.day_completed)>0 && (Number(e.customers)<3 || Number(e.largest)*2>Number(e.day_completed)),
          lastCompletedAt: e?.last_completed ? new Date(e.last_completed).toISOString() : undefined, observedSlots: peak, attempts: Number(e?.attempts ?? 0),
          requests: Number((o.completedOnly ? e?.requests : e?.attempts) ?? 0), success: Number(e?.success ?? 0), p95Seconds: Number(e?.p95 ?? 0),
          recentCompletionP95: e?.recent_p95 == null ? undefined : Number(e.recent_p95),
          uptime7d: Math.min(1, Number(row.up) / expected), sshPassRate: Number(row.ssh ?? 0), gpuWorkRate: Number(work ?? 0),
          ttftP95Ms: us ? Number(e.us_p95) : all ? Number(e.all_p95) : null, ttftMedianMs: us ? Number(e.us_p50) : all ? Number(e.all_p50) : null,
          latencyBasis: us ? 'us' : all ? 'all' : 'none', evidenceSince: (kept ? carriedSince! : regSince).toISOString(), evidenceCarried: kept, kyc, agreement: !!row.agreement, sshHistoryDays: Number(row.ssh_days ?? 0)};
      });
    }
  }
  if (o.demand) {
    // One bounded reporting query, no large parallel shared-memory hashes.
    await sql`SET LOCAL statement_timeout='120s'`;
    await sql`SET LOCAL max_parallel_workers_per_gather=0`;
    await sql`SET LOCAL work_mem='32MB'`;
    await sql`SET LOCAL enable_nestloop=off`;
    await sql`SET LOCAL enable_mergejoin=off`;
  }
  const {evidence,demand} = await weeklyEvidence(sql,now,wallets,windows);
  o.demand?.push(...demand);
  return windows.map((w,i) => build[i]!(evidence.get(w.hotkey + '|' + w.model)));
}

// Only the launch position is capped. Keep the underlying test result intact.
function projectedUnits(c: V2Candidate) {
  const proven = unitsFor(c.model, c.provenSlots, c.ceilingUnits);
  return c.model === DS1214 && (c.launchActive || c.awaitingPeer) ? Math.min(proven, DS_LAUNCH.gpuUnits) : proven;
}

export class PaidRostersV2 {
  private deepSeekStart?: number;
  private trials = new QualificationController();
  private context?: {wallets:string[]; persons:ReadonlyMap<string,string>};
  private currentAsOf = 0;
  private temporary?: {preparedAt:string; checkedAt:number; seats:VacancySeat[]};
  private refreshingTrials = false;
  private needsSnapshot = false;
  current?: V2Roster; preview?: V2Roster; upcoming?: V2Roster;
  quality?: (hotkey: string, model: string) => {service_ms: number | null; deprioritized: boolean; attempts?:number; failed?:number};
  persons?: () => Promise<ReadonlyMap<string, string>>;
  private readonly startedAt: number;
  private running = false; private lastPreview = 0; private frozen = false;
  private evidencePrevious?: V2Roster;
  private evidencePrior?: V2Roster;
  private evidenceTargets: TierTarget[] = [];
  private candidates: V2Candidate[] = []; private progress = new Map<string, string>();
  private pauses = new Map<string, number>();
  private challenges = new Map<string, number>(); private demand: Demand[] = [];
  private poolPerEpoch = 0; private cash7d = new Map<string, number>();
  private quote?: {epoch: number; tao_usd: number; daily_miner_tao: number; quoted_at: string};
  private revenue24h: number | null = null; private streaks = new Map<string, number>();
  private picks = new Map<string, number>(); private rotations = new Map<string, number>();
  readonly term: number;
  constructor(private sql: SQL, readonly from: number, private epochMs: number, private live: () => Live[],
    private o: {qualificationFrom?:number; livenessSeconds: number; barMs: number; ceilings?: Readonly<Record<string, number>>}, private now = Date.now) {
    if (!Number.isSafeInteger(from) || from <= 0) throw Error('invalid_paid_roster_cutover');
    this.startedAt = this.now();
    this.term = Math.ceil(DAY_MS / epochMs);
  }
  /** Earliest publication of the activation term: 24 hours before its first epoch. */
  get publishBy() { return new Date(this.from * this.epochMs - DAY_MS).toISOString(); }

  // Keep prices and the current routing plan fresh independently of weekly analytics.
  async refreshQuote() {
    const [quote] = await this.sql`SELECT epoch,pool_micro_usd,tao_usd,daily_miner_tao,quoted_at
      FROM subnet_reward_quotes ORDER BY epoch DESC LIMIT 1`;
    if (!quote || Number(quote.epoch) < (this.quote?.epoch ?? 0)) return;
    this.poolPerEpoch = Number(quote.pool_micro_usd);
    this.quote = {epoch: Number(quote.epoch), tao_usd: Number(quote.tao_usd),
      daily_miner_tao: Number(quote.daily_miner_tao), quoted_at: new Date(quote.quoted_at).toISOString()};
  }

  async refresh(reconnecting = false) {
    await this.refreshQuote().catch(() => console.warn('roster_quote_unavailable'));
    if (this.running) return;
    this.running = true;
    try {
      const now = this.now(), epoch = Math.floor(now / this.epochMs);
      this.current = epoch >= this.from ? await rosterForEpoch(this.sql, epoch, this.epochMs, this.from) : undefined;
      this.currentAsOf=epoch;
      // Load published assignments immediately, but don't adjudicate challenges
      // against a partial fleet during the initial reconnect wave.
      if (reconnecting && this.deepSeekStart === undefined) {
        const [launch] = await this.sql`SELECT started_at FROM subnet_model_launches WHERE model=${DS1214}`;
        if (launch) this.deepSeekStart = new Date(launch.started_at).getTime();
      }
      if (reconnecting || now - this.lastPreview < 300_000) return;
      const next = this.from + Math.max(0, Math.floor((epoch - this.from) / this.term) + 1) * this.term;
      const target = next * this.epochMs - now < DAY_MS ? next + this.term : next;
      const progress = new Map<string, string>();
      const persons = await this.persons?.().catch(() => undefined);
      const awaitingProbe = new Set<string>();
      const {candidates, demand, wallets, live, start} = await this.sql.begin(async tx => {
        await tx`SET LOCAL statement_timeout='20s'`;
        const live = this.live(), wallets = await minerWallets(tx as unknown as SQL, live, now);
        const demand: Demand[] = [];
        const candidates = await rosterCandidatesV2(tx as unknown as SQL, live, now, progress,
          {awaitingProbe, livenessSeconds: this.o.livenessSeconds, persons, wallets, completedOnly:this.newTrials(), ceilings: this.o.ceilings, demand});
        const start = this.deepSeekStart ?? await launchStart(tx as unknown as SQL,now);
        return {candidates, demand, wallets, live, start};
      });
      if(now>=POLICY_START && now>=STABLE.at+7*DAY_MS){
        const [latest]=await this.sql`SELECT payload FROM subnet_epochs WHERE epoch=${epoch-1}`;
        const policy=latest && JSON.parse(latest.payload).version_policy?.rollout;
        if(policy?.exclude && policy.version===STABLE.version){
          const versions=new Map(live.map(m=>[m.hotkey,m.version]));
          for(const c of candidates) if(versions.get(c.hotkey)!==policy.version) c.requiredVersion=policy.version;
        }
      }
      for (const c of candidates) {
        if (c.model === DS1214) {
          c.awaitingPeer = start === undefined;
          c.launchActive = inLaunch(start,now);
        }
        const q = this.quality?.(c.hotkey, c.model);
        c.serviceMs = q?.service_ms; c.unhealthy = q?.deprioritized;
        if(q?.deprioritized && q.attempts && q.failed!=null)
          c.dispatchWarning = 'Recent dispatch failures: '+q.failed+'/'+q.attempts+'. '+dispatchRule(q.attempts)+'.';
      }
      const previous = await rosterForEpoch(this.sql, target - 1, this.epochMs, this.from);
      // Never infer a promotion from a preview or a carried-forward stale roster.
      const priorEnd = target - this.term - 1;
      const prior = previous?.epoch === target - 1 && priorEnd >= this.from
        ? await readRosterV2(this.sql, priorEnd, this.epochMs) : undefined;
      const vacancy = new Set<string>();
      const beating = beatingNow(previous, candidates, this.o.barMs, vacancy, prior);
      const {clocks: challenges, pauses, ready} = await this.sql.begin(async tx => {
        const stored = new Map<string,number>(), pausedAt = new Map<string,number>();
        for (const r of await tx`SELECT model,tier,hotkey,since,paused_at FROM subnet_roster_challenges`) {
          const key = `${r.model}|${r.tier}|${r.hotkey}`;
          stored.set(key, new Date(r.since).getTime());
          if (r.paused_at) pausedAt.set(key, new Date(r.paused_at).getTime());
        }
        // Hold existing clocks only. Never admit a miner or grant ready time on missing evidence.
        for (const key of stored.keys()) {
          const [model,,hotkey] = splitKey(key);
          if (awaitingProbe.has(hotkey) && live.some(m=>m.hotkey===hotkey && m.models.includes(model)) &&
              await restartProbePending(tx as unknown as SQL,hotkey,this.startedAt,now)) vacancy.add(key);
        }
        const next = advanceChallenges(stored, pausedAt, beating, vacancy, now);
        // The gateway role has INSERT and DELETE only. Replace changed rows atomically.
        for (const key of new Set([...stored.keys(), ...next.clocks.keys()])) {
          const since = next.clocks.get(key), paused = next.pauses.get(key);
          if (since === stored.get(key) && paused === pausedAt.get(key)) continue;
          const [model, tier, hotkey] = splitKey(key);
          if (stored.has(key)) await tx`DELETE FROM subnet_roster_challenges WHERE model=${model} AND tier=${tier} AND hotkey=${hotkey}`;
          if (since !== undefined) await tx`INSERT INTO subnet_roster_challenges(model,tier,hotkey,since,paused_at)
            VALUES(${model},${tier},${hotkey},${new Date(since)},${paused === undefined ? null : new Date(paused)}) ON CONFLICT DO NOTHING`;
        }
        return next;
      });
      // Show launch vacancies even before a candidate qualifies. Never publish an empty pilot allocation.
      const enroll = start !== undefined && (previous?.targets.some(t=>t.model===DS1214) ||
        candidates.some(c=>c.model===DS1214 && !qualification(c,this.o.barMs)));
      const launching = start !== undefined && inLaunch(start,now);
      const targets = sizeTargets(demand, previous?.targets, target, this.epochMs, (enroll || launching) && start !== undefined ? {start,now} : undefined);
      const preview = planRosterV2(target, targets, candidates, {previous, prior, ready, barMs: this.o.barMs, now});
      // Publish every epoch of the term atomically, at least 24 hours before it starts. Never rewritten.
      if (target * this.epochMs - now <= DAY_MS + this.epochMs && !(await readRosterV2(this.sql, target, this.epochMs))) {
        const publish = launching && !enroll ? planRosterV2(target, targets.filter(t=>t.model!==DS1214), candidates,
          {previous, prior, ready, barMs: this.o.barMs, now}) : preview;
        await this.sql`INSERT INTO subnet_paid_rosters(epoch,published_at,plan)
          SELECT e,statement_timestamp(),jsonb_set(${JSON.stringify(publish)}::text::jsonb,'{epoch}',to_jsonb(e))
          FROM generate_series(${target}::bigint,${target + this.term - 1}::bigint) e
          WHERE statement_timestamp()<=${new Date(target * this.epochMs - DAY_MS)}
          ON CONFLICT(epoch) DO NOTHING`;
      }
      this.upcoming = await readRosterV2(this.sql, next, this.epochMs);
      const published = await readRosterV2(this.sql, target, this.epochMs);
      this.preview = published ?? preview;
      this.frozen = !!published;
      this.deepSeekStart = start;
      this.evidencePrior = prior; this.evidencePrevious = previous; this.evidenceTargets = targets;
      this.candidates = candidates; this.progress = progress; this.challenges = challenges; this.pauses = pauses; this.demand = demand;
      this.lastPreview = now;
      this.context = persons ? {wallets,persons} : undefined;

      this.needsSnapshot=true;
      void this.refreshQualification();
      // Publish routing evidence before computing optional economic projections.
      // Vesting progress for the preview: outage-free streak over the signed epochs, newest first.
      const vest = epochsFor(V2.vestMs, this.epochMs);
      const reviewed=new Set<string>();
      const history = await readVestingHistory(this.sql, epoch, vest + this.term, undefined, reviewed);
      const first = history.findIndex(h => h !== null);
      this.streaks = new Map(candidates.map(c => [c.hotkey, first < 0 ? 0 : cleanStreak(c.hotkey, history[first]!, history.slice(first + 1, first + vest))]));
      // This is a conditional live view only. Never feed temporary seats into
      // publication, incumbency, challenges or the base payout calculation.
      this.temporary=undefined;
      if(this.current && reviewed.size && first>=0 && first<=1 && epoch*this.epochMs>=POLICY_START) {
        try {
          const locked=await lockedSeats(this.sql,this.current,epoch,this.epochMs,this.from,(m,_reg,at)=>{
            const required=vest+epoch-Math.floor(at/this.epochMs);
            return required<=history.length && history.slice(first,required).every(r=>
              r?.[m.hotkey] && !r[m.hotkey].gated && r[m.hotkey].uptime>=V2.outageUptime) &&
              live.some(x=>x.hotkey===m.hotkey && x.version===STABLE.version) && this.readyForSeat(m);
          },now,'live');
          if(locked) {
            const seats=await reviewedVacancies(this.sql,this.current,locked,reviewed,this.epochMs);
            if(seats.length) this.temporary={preparedAt:this.current.preparedAt,checkedAt:now,seats};
          }
        } catch { console.warn('live_vacancies_unavailable'); }
      }
      if (await exists(this.sql, 'subnet_funding_events')) {
        const cash = await this.sql`SELECT s.hotkey,sum(f.delta)::float8 cash FROM subnet_funding_events f JOIN subnet_served s ON s.job_id=f.job_id
          WHERE f.occurred_at>=${new Date(now - WEEK_MS)} GROUP BY s.hotkey`;
        this.cash7d = new Map(cash.map((r: any) => [String(r.hotkey), Math.max(0, Number(r.cash))]));
        const [day] = await this.sql`SELECT coalesce(sum(delta) FILTER(WHERE delta>0),0)::float8 usd FROM subnet_funding_events WHERE occurred_at>=${new Date(now - DAY_MS)}`;
        this.revenue24h = Math.round(Number(day.usd) / 1e4) / 100;
      }
    } finally { this.running = false; }
  }

  /** Routing uses the epoch's assignment from activation on. */
  active():V2Roster|undefined {
    const now=this.now(), epoch=Math.floor(now/this.epochMs);
    if(epoch<this.from) return;
    const base=this.current, extra=this.temporary;
    if(!base || base.epoch!==epoch || !extra || base.preparedAt!==extra.preparedAt ||
      now<extra.checkedAt || now-extra.checkedAt>600_000) return base;
    const seats=extra.seats.filter(m=>epoch<m.until_epoch && this.readyForSeat(m));
    if(!seats.length) return base;
    return {...base,members:[...base.members,...seats],filledUnits:base.filledUnits+seats.reduce((n,m)=>n+m.units,0)};
  }

  async refreshQualification() {
    const now=this.now(), plan=this.active(), context=this.context;
    if (!this.o.qualificationFrom || !plan || !context || this.refreshingTrials ||
        now-this.lastPreview>600_000 || (!this.needsSnapshot && this.trials.fresh(now,plan) && now-this.trials.observed<60_000)) return;
    this.refreshingTrials=true;
    try {
      const candidates=this.candidates;
      const since=Object.fromEntries(candidates.filter(c=>c.evidenceSince).map(c=>[c.hotkey+'|'+c.model,c.evidenceSince!]));
      const stats=await loadQualificationEvidence(this.sql,now,context.wallets,this.o.livenessSeconds,since,this.epochMs);
      if (this.context===context) {
        this.trials.update(plan,candidates,context.persons,stats,now,this.o.livenessSeconds,this.o.barMs);
        this.needsSnapshot=false;
      }
    } catch { console.warn('qualification_refresh_failed'); }
    finally { this.refreshingTrials=false; }
  }

  private newTrials() { return Math.floor(this.now()/this.epochMs)>=(this.o.qualificationFrom??Infinity); }

  /** Keep the legacy rotation until the announced epoch boundary. */
  trial(model: string, free: [string, number][], zdr=false, ticket?:RecoveryTicket) {
    if (!free.length || this.now() - this.lastPreview > 600_000) return;
    if (this.newTrials()) {
      const now=this.now(), plan=this.active();
      if (this.needsSnapshot || !this.context || !this.trials.fresh(now,plan) || this.currentAsOf!==Math.floor(now/this.epochMs)) return;
      const owners=new Map(this.live().map(m=>[m.hotkey,m.owner]));
      const available=new Set(free.map(([h])=>h));
      const eligible=new Set(this.candidates.filter(c=>c.model===model && available.has(c.hotkey) &&
        owners.get(c.hotkey)===c.owner && !c.unhealthy && (!zdr || c.zdr)).map(c=>c.hotkey));
      return this.trials.pick(model,zdr,eligible,now,ticket);
    }
    const count = (this.picks.get(model) ?? 0) + 1;
    this.picks.set(model, count % 20);
    if (count % 20) return;
    const assigned = new Set(this.active()?.members.map(m => m.hotkey));
    const available = new Set(free.map(([h]) => h));
    const byOwner = new Map<string, string[]>();
    for (const c of this.candidates) {
      if (c.model !== model || !available.has(c.hotkey) || assigned.has(c.hotkey) || c.unhealthy ||
        (c.requests >= requestMinimum(c) && c.ttftP95Ms !== null)) continue;
      byOwner.set(c.owner, [...(byOwner.get(c.owner) ?? []), c.hotkey]);
    }
    const owners = [...byOwner.keys()].sort();
    if (!owners.length) return;
    const i = this.rotations.get(model) ?? 0;
    this.rotations.set(model, i + 1);
    const keys = byOwner.get(owners[i % owners.length])!.sort();
    return keys[Math.floor(i / owners.length) % keys.length];
  }

  /** Shadow estimate at the latest pool quote, full uptime, vested; leftover assumes today's fill. */
  private projection(units: number, hotkey: string, plan?: V2Roster) {
    const perDay = this.poolPerEpoch * DAY_MS / this.epochMs / 1e6;
    const capacityDay = perDay * 0.75, trafficDay = perDay - capacityDay;
    if (!plan || !perDay) return null;
    const perUnit = capacityDay / plan.totalUnits;
    const traffic = 0.7 * (this.cash7d.get(hotkey) ?? 0) / 7 / 1e6;
    const trafficTotal = [...this.cash7d.values()].reduce((n, c) => n + 0.7 * c / 7 / 1e6, 0);
    const unused = (Math.max(this.now(),plan.epoch*this.epochMs)>=POLICY_START ? 0 : Math.max(0, capacityDay - plan.filledUnits * perUnit)) + Math.max(0, trafficDay - trafficTotal);
    const scores = new Map(plan.members.map(m => [m.hotkey, Math.round(m.units * 1e6)]));
    if (!scores.has(hotkey) && units > 0 && this.candidates.some(c => c.hotkey === hotkey))
      scores.set(hotkey, Math.round(units * 1e6));
    const epoch = Math.max(plan.epoch, Math.floor(this.now() / this.epochMs));
    const {distributable} = rolloverBudget(epoch, BigInt(Math.floor(unused * 1e6)));
    const shares = splitRollover(distributable, scores);
    const leftover = units > 0 ? Number(shares.get(hotkey) ?? 0n) / 1e6 : 0;
    const r = (x: number) => Math.round(x * 100) / 100;
    return {basis: 'shadow', capacity_usd_day: r(units * perUnit), traffic_usd_day: r(traffic), leftover_usd_day: r(leftover),
      total_usd_day: r(units * perUnit + traffic + leftover), per_unit_usd_day: r(perUnit), pool_usd_day: r(perDay)};
  }

  private retainsSeat(c: V2Candidate, tier: Tier) {
    return retainsLowDemandSeat(c,this.evidenceTargets.find(t=>t.model===c.model && t.tier===tier),this.evidencePrevious,this.evidencePrior);
  }

  readyForSeat(m: V2Member) {
    const age=this.now()-this.lastPreview;
    if(!this.lastPreview || age<0 || age>600_000 || !this.live().some(x=>
      x.hotkey===m.hotkey && x.owner===m.owner && x.models.includes(m.model))) return false;
    const c=this.candidates.find(x=>x.hotkey===m.hotkey && x.model===m.model);
    return !!c && c.owner===m.owner && personOf(c)===m.person && c.gpus.length===m.gpus.length &&
      m.gpus.every(g=>c.gpus.includes(g)) && eligibleFor(c,m.tier) && !qualification(c,this.o.barMs) &&
      unitsOf(c)>=m.units && this.quality?.(m.hotkey,m.model)?.deprioritized===false;
  }

  private ranked(model: string, tier: Tier) {
    const slots = model === DS1214 ? DS_LAUNCH.slots : MODEL_SPECS.find(s => s.model === model)!.slots;
    return this.candidates.filter(c => c.model === model && eligibleFor(c, tier) && !qualification(c, this.o.barMs, this.retainsSeat(c, tier)))
      .sort((a, b) => compareCandidates(a, b, slots));
  }

  lookup(hotkey: string) {
    const plan = this.preview;
    const evidence = this.candidates.filter(c => c.hotkey === hotkey).map(c => {
      const member = plan?.members.find(m => m.hotkey === hotkey && m.model === c.model);
      const retained = member ? this.retainsSeat(c, member.tier) : TIERS.some(tier => this.retainsSeat(c, tier));
      const fail = qualification(c, this.o.barMs, retained);
      const tiers = TIERS.filter(t => eligibleFor(c, t)).map(tier => {
        const rank = this.ranked(c.model, tier).findIndex(x => x.hotkey === hotkey);
        const key = `${groupKey(c.model, tier)}|${hotkey}`, since = this.challenges.get(key), pausedAt = this.pauses.get(key);
        return {tier, rank: rank < 0 ? null : rank + 1, of: this.ranked(c.model, tier).length,
          challenge: since ? {since: new Date(since).toISOString(), paused: pausedAt !== undefined, ready_at: pausedAt !== undefined ? null : new Date(since + V2.challengeMs).toISOString()} : null};
      });
      const units = member?.units ?? (fail ? 0 : projectedUnits(c));
      return {model: c.model, load_test: loadTestOf(c), assigned: member ? {tier: member.tier, role: member.role, rank: member.rank, units: member.units, incumbent: member.incumbent} : null,
        tiers, qualification: fail ?? 'Qualified for selection', qualified: !fail,
        progress: {...(this.context && this.trials.fresh(this.now(),this.active()) && this.now()-this.lastPreview<=600_000 ? this.trials.lookup(c) : {}),
          requests: c.requests, required_requests: retained ? 0 : requestMinimum(c), success: c.success, p95_completion_seconds: c.p95Seconds, observed_slots: c.observedSlots,
          evidence_since: c.evidenceSince ?? null, carried_from_previous_hardware: !!c.evidenceCarried},
        uptime_7d: c.uptime7d, ssh_pass_rate_7d: c.sshPassRate, gpu_work_rate_7d: c.gpuWorkRate,
        normalized_ttft_ms: {p95: c.ttftP95Ms, median: c.ttftMedianMs, basis: c.latencyBasis, bar_p95: this.o.barMs},
        projected_v2: this.projection(member ? member.units : 0, hotkey, plan), projected_v2_if_assigned: member ? undefined : this.projection(units, hotkey, plan)};
    });
    return {policy: V2_POLICY, hotkey, earliest_start: new Date(this.from * this.epochMs).toISOString(), checked_at: this.lastPreview || null, status: this.progress.get(hotkey) ??
      'Check admission, miner version (0.2.5 or newer), and that the miner is online and serving.', evidence, v2: this.v2Of(hotkey)};
  }

  /** The miner-pages `v2` object (docs/PAID-CAPACITY.md, Public preview). Null until the hotkey is a candidate. */
  private v2Of(hotkey: string) {
    const own = this.candidates.filter(c => c.hotkey === hotkey);
    if (!own.length) return null;
    const member = this.preview?.members.find(m => m.hotkey === hotkey);
    const c = (member && own.find(x => x.model === member.model)) ?? own.find(x => !qualification(x, this.o.barMs, TIERS.some(tier => this.retainsSeat(x, tier)))) ?? own[0];
    const tier: Tier = member?.tier ?? (eligibleFor(c, 'zdr') ? 'zdr' : 'open');
    const early = c.model === DS1214 && (member
      ? this.preview?.targets.some(t=>t.model===DS1214 && t.launchStartedAt !== undefined)
      : c.awaitingPeer || c.launchActive);
    const vest = epochsFor(early ? DS_LAUNCH.vestMs : V2.vestMs, this.epochMs), hours = (e: number) => Math.round(e * this.epochMs / 3_600_000);
    const target = this.preview?.targets.find(t => t.model === c.model && t.tier === tier);
    const ranked = this.ranked(c.model, tier), at = ranked.findIndex(x => x.hotkey === hotkey);
    const holders = this.preview?.members.filter(m => m.model === c.model && m.tier === tier) ?? [];
    // Fill order protects incumbents and is not necessarily rank order.
    const holderKeys = new Set(holders.map(m => m.hotkey));
    const weakest = ranked.filter(x => holderKeys.has(x.hotkey)).at(-1);
    let gap: string | null = null;
    if (!member && weakest && at >= 0) {
      const names = ['uptime', 'SSH pass rate', 'GPU-work rate'], steps = [10, 1, 1];
      const mine = rankKey(c), theirs = rankKey(weakest);
      const i = mine.findIndex((v, k) => v !== theirs[k]);
      gap = i < 0 ? 'tied on ranking criteria' : `${names[i]} ${Math.abs(theirs[i] - mine[i]) / steps[i]} percentage points ${mine[i] < theirs[i] ? 'lower' : 'higher'}`;
    }
    const key = `${groupKey(c.model, tier)}|${hotkey}`, since = this.challenges.get(key), pausedAt = this.pauses.get(key);
    const units = member?.units ?? projectedUnits(c);
    const p = this.projection(units, hotkey, this.preview);
    return {tier, kyc: c.kyc ?? 'none', agreement: !!c.agreement, uptime_7d: c.uptime7d, ssh_history_days: c.sshHistoryDays ?? 0,
      load_test: loadTestOf(c), vesting: {hours: hours(Math.min(this.streaks.get(hotkey) ?? 0, vest)), of: hours(vest)},
      position: member ? {model: member.model, role: member.role, units: member.units, slots: member.slots} : null,
      rank: at >= 0 ? {model: c.model, rank: at + 1, positions: target ? target.primary + target.reserve : 0, weakest_holder_gap: gap} : null,
      challenge: since ? {model: c.model, since: new Date(since).toISOString(), paused: pausedAt !== undefined, hours: Math.floor(((pausedAt ?? this.now()) - since) / 3_600_000), of: V2.challengeMs / 3_600_000} : null,
      projected_usd_per_day: p ? {capacity: p.capacity_usd_day, traffic: p.traffic_usd_day, leftover: p.leftover_usd_day, basis: member ? 'assigned' : 'if_assigned'} : null};
  }

  /** Public pool economics for the miner pages, from the latest pinned pool quote. */
  economics() {
    if (!this.quote || !this.poolPerEpoch) return null;
    const pool = this.poolPerEpoch * DAY_MS / this.epochMs / 1e6, units = this.current?.totalUnits ?? this.preview?.totalUnits ?? null;
    const r = (x: number) => Math.round(x * 100) / 100;
    return {updated: this.quote.quoted_at, quote_epoch: this.quote.epoch,
      stale: this.now() >= (this.quote.epoch + 1) * this.epochMs || this.now() - Date.parse(this.quote.quoted_at) > this.epochMs + 600_000,
      policy: V2_POLICY, activation: new Date(this.from * this.epochMs).toISOString(),
      earliest_start: new Date(this.from * this.epochMs).toISOString(), from_epoch: this.from,
      // The gateway prices the pool from TAO: daily miner emissions in TAO x TAO-USD. It does not quote alpha.
      alpha_usd: null, miner_alpha_per_day: null, tao_usd: this.quote.tao_usd, miner_tao_per_day: this.quote.daily_miner_tao,
      miner_pool_usd_per_day: r(pool), miner_share: 0.41, capacity_share: 0.75, usage_share: 0.25, usage_cash_multiplier: 0.7, customer_cap: 0.25,
      capacity_units: units, usd_per_unit_day: units ? r(pool * 0.75 / units) : null, usage_revenue_usd_24h: this.revenue24h,
      leftover: 'roster_capacity', leftover_burn_from_epoch: ROLLOVER_BURN_FROM, leftover_burn_fraction: 0.5, leftover_position_cap: Number(V2.rolloverCapPercent) / 100, vesting_hours: V2.vestMs / 3_600_000};
  }

  /** Compact per-hotkey v2 preview for the main leaderboard. Full detail: ?view=capacity&hotkey=. */
  brief(hotkey: string) {
    const e = this.lookup(hotkey).evidence;
    if (!e.length) return null;
    const best = e.find(x => x.assigned) ?? e.find(x => x.qualified) ?? e[0];
    const projected = best.projected_v2 ?? best.projected_v2_if_assigned ?? null;
    return {model: best.model, assigned: best.assigned, ranks: best.tiers, qualified: best.qualified, qualification: best.qualification,
      uptime_7d: best.uptime_7d, ssh_pass_rate_7d: best.ssh_pass_rate_7d, gpu_work_rate_7d: best.gpu_work_rate_7d,
      normalized_ttft_ms: best.normalized_ttft_ms, projected_usd_day: projected?.total_usd_day ?? null, projection_basis: projected ? (best.projected_v2 ? 'assigned' : 'if_assigned') : null};
  }

  deepSeekLaunch() { return launchInfo(this.deepSeekStart,this.now()); }

  view() {
    const pub = (p?: V2Roster) => p ? publicRosterV2(p) : null;
    return {policy: V2_POLICY, deepseek_launch: this.deepSeekLaunch(), qualification_routing: this.o.qualificationFrom ? {
      from_epoch:this.o.qualificationFrom,active:this.newTrials(),evidence_at:this.trials.observed || null,
      ready:!this.needsSnapshot && !!this.context && this.currentAsOf===Math.floor(this.now()/this.epochMs) && this.trials.fresh(this.now(),this.active()) && this.now()-this.lastPreview<=600_000,
      full_share:0.05,vacant_share:0.10,customer_diversity:'observe_only'} : undefined, from_epoch: this.from, activation: new Date(this.from * this.epochMs).toISOString(),
      earliest_start: new Date(this.from * this.epochMs).toISOString(), publish_by: this.publishBy,
      notice_hours: 24, term_hours: 24, term_epochs: this.term, preview_frozen: this.frozen,
      budget: {capacity_percent: 75, traffic_percent: 25, traffic_cash_multiplier: 0.7, customer_cap: 0.25, leftover: 'roster_capacity', leftover_burn_from_epoch: ROLLOVER_BURN_FROM, leftover_burn_fraction: 0.5, leftover_position_cap: Number(V2.rolloverCapPercent) / 100},
      vesting_hours: V2.vestMs / 3_600_000, outage_uptime_below: V2.outageUptime, challenge_hours: V2.challengeMs / 3_600_000,
      growth: {trigger: 'peak_7d > 0.8 x roster capacity', headroom: V2.headroom, shrink_notice_days: V2.shrinkNoticeMs / DAY_MS},
      latency_bar: {p95_normalized_ttft_ms: this.o.barMs, customers: 'US', min_samples: V2.minTimedSamples},
      ranking: ['uptime_7d', 'ssh_pass_rate_7d', 'gpu_work_rate_7d', 'operator_diversity', 'observed_concurrency', 'normalized_service_time', 'hotkey'],
      demand_7d: this.demand,
      models: [...MODEL_SPECS, {model:DS1214}].map(({model}) => ({model, tiers: Object.fromEntries(TIERS.filter(tier=>model!==DS1214 || tier==='open').map(tier => {
        const t = this.preview?.targets.find(x => x.model === model && x.tier === tier);
        return [tier, {positions: t ? t.primary + t.reserve : 0, filled: this.preview?.members.filter(m => m.model === model && m.tier === tier).length ?? 0}];
      }))})),
      active: pub(this.active()), upcoming: pub(this.upcoming), preview: pub(this.preview),
      challenges: [...this.challenges].map(([k, since]) => { const [model, tier, hotkey] = splitKey(k);
        return {model, tier, hotkey, since: new Date(since).toISOString(), paused: this.pauses.has(k), ready_at: this.pauses.has(k) ? null : new Date(since + V2.challengeMs).toISOString()}; }),
      miners: [...new Set(this.candidates.map(c => c.hotkey))].sort().map(h => this.lookup(h)),
      no_guaranteed_income: true};
  }
}

function splitKey(key: string): [string, Tier, string] {
  const i = key.lastIndexOf('|'), j = key.lastIndexOf('|', i - 1);
  return [key.slice(0, j), key.slice(j + 1, i) as Tier, key.slice(i + 1)];
}

// The first scheduled probe can take 5 minutes + 2.5 minutes of jitter plus
// the stream timeout. Bound repeated restarts by the last real successful probe.
export async function restartProbePending(sql: SQL, hotkey: string, started: number, now: number) {
  if (now < started || now-started >= 10*60_000) return false;
  const [last] = await sql`SELECT ok,created_at FROM subnet_checks
    WHERE hotkey=${hotkey} AND kind='liveness' AND created_at>=${new Date(now-30*60_000)} AND created_at<=${new Date(now)}
    ORDER BY created_at DESC,id DESC LIMIT 1`;
  return last?.ok === true && new Date(last.created_at).getTime()<started;
}
