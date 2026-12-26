import { rollout, POLICY_START } from './rollout';
import { countVersionSamples, MINIMUM_REWARD_VERSION, OUTDATED_FACTOR, versionAdjustment, type VersionPolicy, type VersionCounts } from './version-weights';
import { rewardSettlement, type RewardMode } from './miner-rewards';
import { capacityIdentitySamples, type IdentitySamples } from './reward-identity';
import { isBlockedMiner } from './miner-bans';
import { CUSTOMER_CAP, customerLimit } from './customer-cap';
export { CUSTOMER_CAP, customerLimit };
import { ApiError } from './lib/errors';
import type { SQL } from 'bun';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';

/** Wall-clock epochs approximating `epochBlocks` 12-second blocks. */
export const epochOf = (ms: number, epochBlocks: number) => Math.floor(ms / 1000 / (epochBlocks * 12));

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
export function signingKey(seedHex: string) {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(seedHex, 'hex')]), format: 'der', type: 'pkcs8' });
  const publicHex = (createPublicKey(key).export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('hex');
  return { key, publicHex };
}

export interface EpochResult {
  protocol: 'kitani-subnet/v1/epoch'; netuid: number; epoch: number;
  version_policy?: { rollout?: ReturnType<typeof rollout>;  from_epoch: number; minimum: string; outdated_factor: number; burn_hotkey: string; burn_registry_block: number | null; withheld_weight: number; samples: Record<string, VersionCounts> };
  scoring?: 'legacy' | 'work_v2' | 'capacity_v3';
  rewards?: Awaited<ReturnType<typeof rewardSettlement>>['summary'];
  reward_preview?: Awaited<ReturnType<typeof rewardSettlement>> | {unavailable:string};
  identity_withheld_weight?: number;
  preview_weights?: { hotkey: string; weight: number }[];
  /** Jobs left out of usage because the paying account is linked to the serving miner. */
  self_traffic?: { excluded_jobs: number; excluded_usd: number };
  weights: { hotkey: string; weight: number }[];   // sums to 1 (or burns to owner)
  stats: Record<string, { uptime: number; usd: number; gated: boolean }>;
}

/**
 * score = gate * (0.30 * uptime_share + 0.65 * served_share + 0.05 * verification_share)
 * gate is 0 if, in the epoch, the miner failed attestation, a model re-check (not the admission test), a confirmed spot check,
 * or was caught lying as a verifier; or never passed liveness.
 * Uptime is passed liveness checks over the checks a miner online all epoch gets (`expectedLiveness`), so a miner
 * that shows up for one check is not "100% up". Only settled, paid USD counts toward served. No one customer
 * (billing account) counts for more than CUSTOMER_CAP of the counted USD of the miners that qualify: a heavy
 * customer, or a miner paying for its own traffic, is scaled down across the miners it used. Jobs with no known
 * customer count as one customer. No qualifying miner: all weight to the owner hotkey.
 */
/** Liveness checks a miner online for a whole epoch gets: one per interval, less two, which covers jitter at the
 *  epoch's edges and one drain of up to ten minutes (a signed auto-update or a restart) without loss. */
export const expectedLivenessChecks = (epochBlocks: number, livenessSeconds: number) =>
  Math.max(1, Math.floor(epochBlocks * 12 / livenessSeconds) - 2);

const OWNER_EVIDENCE = /readiness_v1=(5[1-9A-HJ-NP-Za-km-z]{47})/;
/** Each hotkey's registered coldkey, from the readiness evidence on its liveness checks. */
export function ownersFrom(checks: { hotkey: string; kind: string; detail?: string | null }[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const c of checks) {
    const m = c.kind === 'liveness' && c.detail ? OWNER_EVIDENCE.exec(c.detail) : null;
    if (m) owners.set(c.hotkey, m[1]!);
  }
  return owners;
}

export function computeWeights(
  checks: { hotkey: string; kind: string; ok: boolean }[],
  served: { hotkey: string; usd: number; customer?: string }[],
  ownerHotkey: string,
  verifications: { hotkey: string; n: number }[] = [],
  workBased = false,
  expectedLiveness = 1,
  owners: ReadonlyMap<string, string> = new Map(),
  identity?: IdentitySamples,
) {
  const stats: EpochResult['stats'] = {};
  const live = new Map<string, [number, number]>();
  for (const c of checks) {
    stats[c.hotkey] ??= { uptime: 0, usd: 0, gated: false };
    // A failed admission test only keeps the model out (the miner is never routed it); it does not gate the epoch.
    if (c.kind !== 'liveness' && c.kind !== 'admission' && !c.ok) stats[c.hotkey].gated = true;
    if (c.kind === 'liveness') { const v = live.get(c.hotkey) ?? [0, 0]; v[1]++; if (c.ok) v[0]++; live.set(c.hotkey, v); }
  }
  for (const s of served) stats[s.hotkey] ??= { uptime: 0, usd: 0, gated: false };
  // Missing checks (offline, draining, connected late) count as failed ones.
  for (const [h, [ok, n]] of live) stats[h].uptime = Math.min(1, ok / Math.max(n, expectedLiveness, 1));
  for (const [hotkey, stat] of Object.entries(stats)) {
    if (stat.uptime === 0 || isBlockedMiner(hotkey, owners.get(hotkey))) stat.gated = true;
  }
  // The customer limit is set over the miners that qualify: gated miners' traffic neither loosens nor tightens it.
  const customerOf = (s: { customer?: string }) => s.customer ?? '';
  const byCustomer = new Map<string, number>();
  for (const s of served) if (!stats[s.hotkey].gated) byCustomer.set(customerOf(s), (byCustomer.get(customerOf(s)) ?? 0) + s.usd);
  const limit = customerLimit([...byCustomer.values()]);
  for (const s of served) {
    const spent = byCustomer.get(customerOf(s)) ?? 0;
    stats[s.hotkey].usd += spent > limit ? s.usd * limit / spent : s.usd;
  }
  const work = new Map(verifications.map(v => [v.hotkey, v.n]));
  const eligible = Object.entries(stats).filter(([, s]) => !s.gated);
  const upTotal = eligible.reduce((a, [, s]) => a + s.uptime, 0), usdTotal = eligible.reduce((a, [, s]) => a + s.usd, 0);
  const workTotal = eligible.reduce((a, [h]) => a + (work.get(h) ?? 0), 0);
  let identityWithheld = 0;
  const raw = eligible.map(([hotkey, s]) => {
    const usageShare = usdTotal ? s.usd / usdTotal : 0;
    const verifierShare = workTotal ? (work.get(hotkey) ?? 0) / workTotal : 0;
    const uptimeShare = upTotal ? s.uptime / upTotal : 0;
    const usageWeight = workBased ? s.uptime * 0.95 * usageShare : 0.65 * usageShare;
    const nonUsageWeight = workBased ? s.uptime * 0.05 * verifierShare : 0.3 * uptimeShare + 0.05 * verifierShare;
    const sample = identity?.get(hotkey);
    const cut = sample ? nonUsageWeight * (sample.total - sample.eligible) / sample.total : 0;
    identityWithheld += cut;
    return { hotkey, weight: usageWeight + (nonUsageWeight - cut) };
  });
  if (identityWithheld > 0) {
    if (!ownerHotkey) throw Error('version_burn_destination_unverified');
    const burn = raw.find(r => r.hotkey === ownerHotkey);
    if (burn) burn.weight += identityWithheld;
    else raw.push({hotkey: ownerHotkey, weight: identityWithheld});
  }
  const total = raw.reduce((a, r) => a + r.weight, 0);
  const weights = total > 0
    ? raw.filter(r => r.weight > 0).map(r => ({ hotkey: r.hotkey, weight: r.weight / total })).sort((a, b) => a.hotkey.localeCompare(b.hotkey))
    : (ownerHotkey ? [{ hotkey: ownerHotkey, weight: 1 }] : []);
  return { weights, stats, identityWithheld: total > 0 ? identityWithheld / total : 0 };
}

export class Epochs {
  versionPolicy?: VersionPolicy;
  verifyRewardBurn?: () => Promise<number>;
  /** From epoch `from`, a miner needs a passing active hardware check (docs/HARDWARE.md) within the
   *  epoch or the 24 hours before it; otherwise it is gated like any failed check. */
  hardwareRequired?: { from: number; passed(from: Date, to: Date): Promise<Set<string>> };
  /** Coldkey -> verified person (one Sumsub identity). Readiness and roster diversity count persons, not coldkeys. */
  persons?: () => Promise<ReadonlyMap<string, string>>;
  private signer;
  constructor(private sql: SQL, seedHex: string, private netuid: number, private epochBlocks: number, private ownerHotkey: string,
    private now = () => Date.now(), private workFromEpoch = Infinity, private livenessSeconds = 300, private rewards?: RewardMode) { this.signer = signingKey(seedHex); }

  get publicKey() { return this.signer.publicHex; }
  current() { return epochOf(this.now(), this.epochBlocks); }

  /** Admission tests are stored as kind 'verify' with detail 'admission:...' (the table's kind constraint is fixed). */
  async recordCheck(hotkey: string, kind: string, ok: boolean, model?: string, detail?: string) {
    if (kind === 'admission') { kind = 'verify'; detail = 'admission:' + (detail ?? (ok ? 'pass' : 'fail')); }
    await this.sql`INSERT INTO subnet_checks(hotkey,epoch,kind,model,ok,detail)
      VALUES(${hotkey},${this.current()},${kind},${model ?? null},${ok},${detail?.slice(0, 500) ?? null})`;
  }
  /** A job a miner served for api2. Its USD is what api2 finally charged (jobs.charged_cost_usd), read at epoch close. */
  /** Set once schema/108-emissions-v2.sql is installed: v2 tier sizing and the latency bar read these columns. */
  servedDetail = false;
  async recordServed(jobId: string, hotkey: string, model: string, detail?: { zdr: boolean; region?: string; ttftMs?: number }) {
    if (this.servedDetail && detail) {
      const region = detail.region && /^[A-Z]{2}$/.test(detail.region) ? detail.region : null;
      const ttft = detail.ttftMs !== undefined && Number.isFinite(detail.ttftMs) && detail.ttftMs >= 0 ? Math.min(Math.round(detail.ttftMs), 2_000_000_000) : null;
      await this.sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd,zdr,region,normalized_ttft_ms)
        VALUES(${jobId},${hotkey},${model},${this.current()},0,${detail.zdr},${region},${ttft}) ON CONFLICT(job_id) DO NOTHING`;
      return;
    }
    await this.sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd)
      VALUES(${jobId},${hotkey},${model},${this.current()},0) ON CONFLICT(job_id) DO NOTHING`;
  }

  /** Completed UTC hours only. The site also combines them into complete UTC days. */
  async modelDemand() {
    const hour = 3_600_000, day = 24 * hour;
    const end = Math.floor(this.now() / hour) * hour;
    const start = Math.floor(end / day) * day - 30 * day;
    const rows = await this.sql`SELECT floor(extract(epoch FROM created_at) / 3600)::int AS hour,
        model, count(*)::int AS requests
      FROM subnet_served WHERE created_at >= ${new Date(start)} AND created_at < ${new Date(end)}
      GROUP BY 1, 2 ORDER BY 1, 2`;
    return { end, rows: rows.map((r: {hour: number; model: string; requests: number}) => ({ at: Number(r.hour) * hour, model: String(r.model), requests: Number(r.requests) })) };
  }

  // Only spot voting eligibility changes. Preserve every original check and gate.
  async eligible(hotkey: string, minAgeMs = 7 * 86_400_000, lookbackMs = 30 * 86_400_000) {
    const now = this.now();
    const [row] = await this.sql`
      WITH history AS (
        SELECT min(created_at) AS first_seen,
          count(*) FILTER (WHERE NOT ok AND kind <> 'liveness' AND COALESCE(detail,'') NOT LIKE 'admission:%'
            AND created_at > ${new Date(now - lookbackMs)}
            AND NOT EXISTS (SELECT 1 FROM subnet_verifier_reviews r WHERE r.check_id=c.id
              AND c.kind='verifier' AND c.detail='disagreed_with_majority')) AS failures,
          max(created_at) FILTER (WHERE NOT ok AND kind='hardware'
            AND detail IN ('hardware:ssh_failed','hardware:proof_failed:insufficient_free_vram')
            AND created_at > ${new Date(now - lookbackMs)}) AS incident
        FROM subnet_checks c WHERE hotkey=${hotkey}
      )
      SELECT first_seen, CASE
        WHEN failures=0 THEN true
        WHEN failures=1 AND incident <= ${new Date(now - 72 * 3_600_000)} THEN (
          SELECT max(created_at) FILTER (WHERE kind='hardware' AND detail='hardware:pass')
               - min(created_at) FILTER (WHERE kind='hardware' AND detail='hardware:pass') >= interval '1 hour'
            AND bool_or(kind='verify' AND COALESCE(detail,'') NOT LIKE 'admission:%')
          FROM subnet_checks WHERE hotkey=${hotkey} AND ok AND kind IN ('hardware','verify')
            AND created_at > history.incident AND created_at <= ${new Date(now)}
        )
        ELSE false END AS eligible
      FROM history`;
    return !!row?.first_seen && new Date(row.first_seen).getTime() <= now - minAgeMs && row.eligible === true;
  }
  async record(hotkey: string, kind: 'spot' | 'verifier', ok: boolean, model: string, detail?: string) {
    await this.recordCheck(hotkey, kind, ok, model, detail);
  }
  async credit(hotkey: string, model: string) {
    await this.sql`INSERT INTO subnet_verifications(hotkey,epoch,model) VALUES(${hotkey},${this.current()},${model})`;
  }

  /** Close an epoch once: compute, sign and store. Re-closing returns the stored result unchanged. */
  async close(epoch: number) {
    if (epoch >= this.current()) throw new Error('epoch_not_finished');
    const [existing] = await this.sql`SELECT payload,signature FROM subnet_epochs WHERE epoch=${epoch}`;
    if (existing) return { payload: existing.payload as string, signature: existing.signature as string };
    const checks = await this.sql`SELECT hotkey,CASE WHEN detail LIKE 'admission:%' THEN 'admission' ELSE kind END AS kind,ok,capacity_identity_eligible,CASE WHEN kind='liveness' THEN detail END AS detail
      FROM subnet_checks c WHERE epoch=${epoch}
      -- Legacy single-probe rows may still be present at upgrade. Gate only
      -- the second failure within 24h. New confirmed pairs gate immediately.
      AND NOT (c.kind='verifier' AND NOT c.ok AND c.detail IS NOT DISTINCT FROM 'known_answer_failed'
        AND NOT EXISTS (SELECT 1 FROM subnet_checks prev WHERE prev.hotkey=c.hotkey
          AND prev.kind='verifier' AND NOT prev.ok AND prev.detail='known_answer_failed'
          AND prev.created_at>=c.created_at-interval '24 hours' AND (prev.created_at,prev.id)<(c.created_at,c.id)
          AND prev.epoch<=c.epoch))
      AND NOT EXISTS (SELECT 1 FROM subnet_verifier_reviews r WHERE r.check_id=c.id AND c.kind='verifier' AND c.detail='disagreed_with_majority' AND NOT c.ok)`;
    if (this.hardwareRequired && epoch >= this.hardwareRequired.from) {
      const epochMs = this.epochBlocks * 12_000;
      const passed = await this.hardwareRequired.passed(new Date(epoch * epochMs - 24 * 3600_000), new Date((epoch + 1) * epochMs));
      for (const hotkey of new Set<string>(checks.map((c: any) => String(c.hotkey))))
        if (!passed.has(hotkey)) checks.push({ hotkey, kind: 'hardware', ok: false, detail: null });
    }
    // Paid USD per miner = api2's final charge for each job it served; unsettled or failed jobs count 0.
    // The customer is the billing account (every key of one user), or the key when it has no user.
    // Self traffic: jobs paid by an account linked to the serving miner (its hotkey or coldkey) count 0.
    const persons = this.rewards && this.persons ? await this.persons() : undefined;
    const owners = ownersFrom(checks as any);
    const self = await this.selfLinkedJobs(epoch, owners);
    const served = (await this.sql`SELECT s.hotkey,COALESCE('user:' || k.user_id, 'key:' || j.api_key_id) AS customer,
        COALESCE(SUM(j.charged_cost_usd),0)::float8 AS usd FROM subnet_served s
      LEFT JOIN jobs j ON j.id=s.job_id AND j.status='completed' LEFT JOIN api_keys k ON k.id=j.api_key_id
      WHERE s.epoch=${epoch} AND s.job_id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(self.jobs)}::text::jsonb))
      GROUP BY 1,2`)
      .map((r: any) => ({ hotkey: r.hotkey, usd: Number(r.usd), customer: r.customer ?? undefined }));
    const work = (await this.sql`SELECT hotkey,COUNT(*)::int AS n FROM subnet_verifications WHERE epoch=${epoch} GROUP BY hotkey`)
      .map((r: any) => ({ hotkey: r.hotkey, n: Number(r.n) }));
    const expected = expectedLivenessChecks(this.epochBlocks, this.livenessSeconds);
    const identity = capacityIdentitySamples(checks as any);
    const { weights, stats, identityWithheld } = computeWeights(checks as any, served, this.ownerHotkey, work, false, expected, owners, identity);
    const fair = computeWeights(checks as any, served, this.ownerHotkey, work, true, expected, owners, identity);
    const active = epoch >= this.workFromEpoch;
    const result: EpochResult = { protocol: 'kitani-subnet/v1/epoch', netuid: this.netuid, epoch, weights: active ? fair.weights : weights, stats, scoring: active ? 'work_v2' : 'legacy', preview_weights: fair.weights };
    const withheld = active ? fair.identityWithheld : identityWithheld;
    if (withheld) result.identity_withheld_weight = withheld;
    if (self.jobs.length) result.self_traffic = { excluded_jobs: self.jobs.length, excluded_usd: self.usd };
    // Commit the signature and refund carry together, in epoch order.
    return this.sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(132031, 0)`;
      const [winner] = await tx`SELECT payload,signature FROM subnet_epochs WHERE epoch=${epoch}`;
      if (winner) return {payload: String(winner.payload), signature: String(winner.signature)};
      const policy = this.versionPolicy && epoch >= this.versionPolicy.from ? this.versionPolicy : undefined;
      const start = epoch * this.epochBlocks * 12000;
      let adoption: ReturnType<typeof rollout> | undefined;
      if (policy && this.netuid===132 && start>=POLICY_START && epoch >= (this.rewards?.v2From??Infinity)) {
        const [previous] = await tx`SELECT payload FROM subnet_epochs WHERE epoch=${epoch-1}`;
        const prior = previous ? JSON.parse(previous.payload).version_policy?.rollout : undefined;
        adoption = rollout(checks as any,stats,persons,start,undefined,undefined,prior?.active);
      }
      const samples = policy ? countVersionSamples(checks as any, adoption) : new Map<string, VersionCounts>();
      if (this.rewards) {
        const apply = epoch >= this.rewards.from;
        if (apply || this.rewards.shadow) {
          const from = this.rewards.transitionFrom;
          const transition = from !== undefined && epoch >= from ? { from, checks, fairFrom:this.rewards.fairFrom, persons, seatCheck:this.rewards.seatCheck } : undefined;
          const settle = (db: SQL) => rewardSettlement(db, epoch, this.epochBlocks * 12000, this.ownerHotkey, stats, apply, samples, transition, self.jobs, identity, this.rewards?.paidFrom, this.rewards?.identityRedistributeFrom, this.rewards?.capacityRolloverFrom, this.rewards?.v2From);
          if (apply) {
            try {
              const payout = await tx.savepoint(sp => settle(sp as unknown as SQL));
              result.scoring = 'capacity_v3';
              result.weights = payout.weights;
              result.rewards = payout.summary;
              delete result.identity_withheld_weight; // capacity_v3 reports the exact withheld microdollars
            } catch (error) {
              if (!(error instanceof Error) || !['reward_pool_quote_unavailable','reward_capacity_coverage_unavailable','paid_roster_unavailable'].includes(error.message)) throw error;
              // A missing prerequisite can defer settlement once the transition starts.
              if (epoch >= (this.rewards.transitionFrom ?? Infinity)) throw error;
              const [previous] = await tx`SELECT 1 FROM subnet_epochs WHERE payload::jsonb->>'scoring'='capacity_v3' LIMIT 1`;
              if (previous) throw error;
              result.reward_preview = {unavailable: error.message};
            }
          } else {
            try {
              result.reward_preview = await tx.savepoint(sp => settle(sp as unknown as SQL));
            } catch (err) {
              const message = err instanceof Error ? err.message : '';
              result.reward_preview = { unavailable: ['reward_pool_quote_unavailable', 'reward_capacity_coverage_unavailable'].includes(message) ? message : 'reward_preview_unavailable' };
            }
          }
        }
      }
      if (!policy && (result.rewards?.allocation_basis || result.rewards?.identity_withheld_micro_usd || result.identity_withheld_weight)) {
        try {
          if (!this.verifyRewardBurn) throw Error('Missing SN132 burn verifier');
          await this.verifyRewardBurn();
        } catch (cause) { throw new Error('version_burn_destination_unverified', { cause }); }
      }
      if (policy) {
        const adjustment = result.rewards
          ? {weights: result.weights, withheld: result.rewards.version_withheld_micro_usd / result.rewards.pool_micro_usd}
          : versionAdjustment(result.weights, samples, this.ownerHotkey);
        let block: number | null = null;
        if (adjustment.withheld || result.rewards || result.identity_withheld_weight) {
          try { block = await policy.verifyBurn(); }
          catch (cause) { throw new Error('version_burn_destination_unverified', { cause }); }
        }
        result.weights = adjustment.weights;
        result.version_policy = { from_epoch: policy.from, minimum: adoption?.cut ? adoption.version : MINIMUM_REWARD_VERSION,
          outdated_factor: adoption?.cut ? 1-adoption.cut/100 : OUTDATED_FACTOR, ...(adoption ? {rollout:adoption} : {}),
          burn_hotkey: this.ownerHotkey, burn_registry_block: block, withheld_weight: adjustment.withheld, samples: Object.fromEntries(samples) };
      }
      const payload = JSON.stringify(result);
      const signature = sign(null, Buffer.from(payload), this.signer.key).toString('hex');
      await tx`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${payload},${signature})`;
      return {payload, signature};
    });
  }

  /**
   * Jobs served or positively funded in `epoch` whose paying account is linked to the serving miner: linked
   * wallets (api2's subnet_customer_wallets: operator links and TAO/alpha senders) include the miner's
   * hotkey or the coldkey reported in the serving epoch's liveness evidence. Without api2 migration 028 the
   * view is absent and nothing is excluded (the previous behaviour); that is logged.
   */
  async selfLinkedJobs(epoch: number, owners: ReadonlyMap<string, string>): Promise<{ jobs: string[]; usd: number }> {
    const [present] = await this.sql`SELECT to_regclass('subnet_customer_wallets') IS NOT NULL AS ok`;
    if (!present?.ok) { console.warn('self_traffic_unavailable: subnet_customer_wallets is missing'); return { jobs: [], usd: 0 }; }
    // Settlement may occur after serving (including across an epoch boundary). Include every
    // positive funding event credited in this epoch, not just requests served in it.
    let fundedJobs: string[] = [];
    if (this.rewards && (epoch >= this.rewards.from || this.rewards.shadow)) {
      const [funding] = await this.sql`SELECT to_regclass('subnet_funding_events') IS NOT NULL AS ok`;
      if (funding?.ok) {
        const ms = this.epochBlocks * 12000;
        const rows = await this.sql`SELECT DISTINCT job_id FROM subnet_funding_events
          WHERE delta>0 AND funded_at>=${new Date(epoch*ms)} AND funded_at<${new Date((epoch+1)*ms)}
            AND occurred_at>=${new Date(epoch*ms)} AND occurred_at<${new Date((epoch+1)*ms)}`;
        fundedJobs = rows.map((r: any) => String(r.job_id));
      }
    }
    const pairs = [...owners].map(([hotkey, coldkey]) => ({ epoch, hotkey, coldkey }));
    // Resolve delayed jobs against the serving epoch's ownership evidence, not today's owner.
    if (fundedJobs.length) {
      const historical = await this.sql`SELECT c.epoch,c.hotkey,c.kind,c.detail FROM subnet_checks c
        WHERE c.kind='liveness' AND c.epoch<>${epoch} AND EXISTS (
          SELECT 1 FROM subnet_served s WHERE s.epoch=c.epoch AND s.hotkey=c.hotkey
            AND s.job_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(fundedJobs)}::text::jsonb)))
        ORDER BY c.id`;
      const epochs = new Map<number, typeof historical>();
      for (const c of historical) {
        const n = Number(c.epoch), list = epochs.get(n) ?? [];
        list.push(c); epochs.set(n, list);
      }
      for (const [n, checks] of epochs)
        for (const [hotkey, coldkey] of ownersFrom(checks as any)) pairs.push({ epoch:n, hotkey, coldkey });
    }
    // Separate indexed epoch and job-id lookups. An OR here can turn each
    // settlement into a parallel scan of the entire jobs and served tables.
    // UNION deduplicates jobs both served and funded in the same epoch.
    const rows = await this.sql`WITH owners AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(pairs)}::text::jsonb) AS o(epoch bigint, hotkey text, coldkey text)),
      candidates AS MATERIALIZED (
        SELECT job_id,hotkey,epoch FROM subnet_served WHERE epoch=${epoch}
        UNION
        SELECT s.job_id,s.hotkey,s.epoch FROM jsonb_array_elements_text(${JSON.stringify(fundedJobs)}::text::jsonb) f(id)
        JOIN subnet_served s ON s.job_id=f.id)
      SELECT DISTINCT s.job_id, COALESCE(j.charged_cost_usd,0)::float8 AS usd FROM candidates s
      JOIN LATERAL (SELECT api_key_id,charged_cost_usd FROM jobs WHERE id=s.job_id LIMIT 1) j ON true
      JOIN api_keys k ON k.id=j.api_key_id
      JOIN subnet_customer_wallets w ON w.user_id=k.user_id
      LEFT JOIN owners o ON o.hotkey=s.hotkey AND o.epoch=s.epoch
      WHERE w.wallet=s.hotkey OR w.wallet=o.coldkey`;
    return { jobs: rows.map((r: any) => String(r.job_id)), usd: rows.reduce((a: number, r: any) => a + (r.usd ? Number(r.usd) : 0), 0) };
  }

  /** Live view of the current epoch: requests served and USD charged so far per miner. */
  async currentServed() {
    const epoch = this.current();
    const rows = await this.sql`SELECT s.hotkey, COUNT(*)::int AS requests,
      COALESCE(SUM(j.charged_cost_usd) FILTER (WHERE j.status='completed'),0)::float8 AS usd
      FROM subnet_served s LEFT JOIN jobs j ON j.id=s.job_id WHERE s.epoch=${epoch} GROUP BY s.hotkey`;
    const seconds = this.epochBlocks * 12;
    return { epoch, started: epoch * seconds * 1000, ends: (epoch + 1) * seconds * 1000,
      miners: rows.map((r: any) => ({ hotkey: r.hotkey as string, requests: Number(r.requests), usd: Number(r.usd) })) };
  }

  private settling?: Promise<void>;

  /** Jobs finishing just after an epoch ends settle in api2 a little later: wait before closing it. */
  async latest(graceMs = 10 * 60_000) {
    const closable = epochOf(this.now() - graceMs, this.epochBlocks) - 1;
    // Share the expensive pre-transaction work too. The database lock and
    // immutable signatures remain authoritative across processes.
    if (!this.settling) {
      this.settling = this.catchUp(closable).finally(() => { this.settling = undefined; });
    }
    await this.settling;
    return this.lastSigned();
  }

  private async catchUp(target: number) {
    if (target < 0) return;
    // Validators poll latest every five minutes. Leave a recovered result
    // visible for one poll even across process restarts.
    const [prior] = await this.sql`SELECT epoch,
      created_at > now() - interval '6 minutes' AND (payload::jsonb->'rewards') ? 'quote_fallback' AS recovering
      FROM subnet_epochs ORDER BY epoch DESC LIMIT 1`;
    if (prior?.recovering) return;
    // Recover short outages in order. Never replay an unbounded history or
    // invent a missing quote, roster or signed result.
    const first = prior ? Math.max(Number(prior.epoch) + 1, target - 2) : target;
    for (let closable = first; closable <= target; closable++) {
      try {
        const closed = await this.close(closable);
        const fallback = JSON.parse(closed.payload).rewards?.quote_fallback;
        if (fallback) {
          console.warn('reward_quote_fallback', closable, fallback.source_epoch);
          break;
        }
      } catch (error) {
        if (!(error instanceof Error) || (error.message !== 'version_burn_destination_unverified' && (!this.rewards || closable < this.rewards.from ||
            !['reward_pool_quote_unavailable','reward_capacity_coverage_unavailable','paid_roster_unavailable'].includes(error.message)))) throw error;
        // Validators retain their last authentic signature and apply their own freshness checks.
        console.warn('reward_epoch_skipped', closable, error.message);
        if (error.message === 'version_burn_destination_unverified') break;
      }
    }
  }

  /** Public display reads must never start or wait for reward settlement. */
  async lastSigned() {
    const [row] = await this.sql`SELECT epoch,payload,signature FROM subnet_epochs ORDER BY epoch DESC LIMIT 1`;
    if (!row) throw new ApiError(503, 'No epoch has closed yet.', 'service_unavailable');
    return { epoch: Number(row.epoch), payload: row.payload as string, signature: row.signature as string, public_key: this.publicKey };
  }
}
