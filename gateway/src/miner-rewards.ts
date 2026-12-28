import { lockedSeats, reviewedVacancies, type SeatCheck, type VacancySeat } from './seat-protection';
import { POLICY_START, STABLE } from './rollout';
import { DS1214 } from './deepseek1214';
import { DS_LAUNCH } from './deepseek-launch';
import { planRoster, readRoster, rosterCapacity, rosterReadiness } from './paid-roster';
import type { SQL } from 'bun';
import { capacityIdentitySamples, type IdentitySamples } from './reward-identity';
import { fairScores, loadFairProfiles } from './fair-capacity';
import type { ServingWindow } from './serving-capacity';
import type { VersionCounts } from './version-weights';
import type { CapacityWindow } from './reward-capacity';
import { readinessShares } from './reward-readiness';
import { fullWindowRates, transitionCapacity, type RewardWindowRow } from './reward-transition';
import { allocateV2, cleanStreak, epochsFor, rosterScoresV2, V2, V2_POLICY } from './emissions-v2';
import { hardwareKey, provenAt } from './load-test';
import { readVestingHistory, rosterForEpoch } from './roster-v2';
import { customerLimit } from './customer-cap';

export interface RewardInput {
  hotkey: string;
  capacity: number;
  cash: bigint;
  debit: bigint;
}
interface RewardAccount {
  hotkey: string;
  gross: bigint;
  base: bigint;
  usage: bigint;
  recovered: bigint;
  debt: bigint;
}
export type RewardMode = { seatCheck?: SeatCheck; from: number; shadow: boolean; transitionFrom?: number; fairFrom?: number; paidFrom?: number; identityRedistributeFrom?: number; capacityRolloverFrom?: number; v2From?: number };
export function rewardMode(setting?: string, from?: string, transition?: string, fair?: string): RewardMode | undefined {
  if (fair && (!transition || !/^[1-9]\d{0,8}$/.test(fair) || Number(fair) < Number(transition)))
    throw Error('Joint capacity must start at or after the reward transition epoch');
  if (transition && (setting !== 'active' || !/^[1-9]\d{0,8}$/.test(transition) || !from || Number(transition) < Number(from)))
    throw Error('Reward transition needs a valid earning epoch at or after reward activation');
  if (!setting || setting === 'off') {
    if (from) throw Error('Reward activation epoch set while disabled');
    return;
  }
  if (setting === 'shadow' && !from) return { from: Infinity, shadow: true };
  if (setting === 'active' && from && /^[1-9]\d{0,8}$/.test(from))
    return { from: Number(from), shadow: false, ...(transition ? {transitionFrom: Number(transition)} : {}), ...(fair ? {fairFrom: Number(fair)} : {}) };
  throw Error('Set KITANI_REWARDS_MODE=shadow or active with KITANI_REWARDS_FROM_EPOCH');
}

// Whole microdollars, with deterministic largest-remainder rounding across hotkeys.
function splitCapacityRemainder(amount: bigint, scores: ReadonlyMap<string, number>) {
  const entries = [...scores].map(([hotkey, score]) => {
    if (!Number.isSafeInteger(score) || score <= 0) throw Error('Invalid verified capacity score');
    return {hotkey, score: BigInt(score), award: 0n, remainder: 0n};
  });
  if (!entries.length || amount === 0n) return new Map<string, bigint>();
  const total = entries.reduce((n, e) => n + e.score, 0n);
  let unassigned = amount;
  for (const e of entries) {
    e.award = amount * e.score / total;
    e.remainder = amount * e.score % total;
    unassigned -= e.award;
  }
  entries.sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    return a.hotkey < b.hotkey ? -1 : a.hotkey > b.hotkey ? 1 : 0;
  });
  // The residual is strictly smaller than the number of recipients.
  for (let i = 0; i < Number(unassigned); i++) entries[i].award++;
  return new Map(entries.map(e => [e.hotkey, e.award]));
}

// Integer microdollars until the final signed weight conversion. Never scale the usage award up.
export function allocateRewards(pool: bigint, inputs: RewardInput[], owner: string, samples = new Map<string, VersionCounts>(), capacityScale?: number, identity?: IdentitySamples, redistributeIdentity = false, rolloverScores?: ReadonlyMap<string, number>) {
  if (pool <= 0n || pool > BigInt(Number.MAX_SAFE_INTEGER) || !owner)
    throw Error('Invalid miner pool or burn destination');
  const capacityBudget = (pool * 75n) / 100n,
    usageBudget = pool - capacityBudget;
  let totalScore = 0n,
    totalDue = 0n;
  const seen = new Set<string>();
  const shares = inputs.map((i) => {
    if (
      !i.hotkey ||
      seen.has(i.hotkey) ||
      !Number.isSafeInteger(i.capacity) ||
      i.capacity < 0 ||
      i.cash < 0n ||
      i.debit < 0n
    )
      throw Error('Invalid reward inputs');
    seen.add(i.hotkey);
    const score = i.hotkey === owner ? 0n : BigInt(i.capacity);
    const due = i.hotkey === owner ? 0n : (i.cash * 7n) / 10n;
    totalScore += score;
    totalDue += due;
    return { ...i, score, due };
  });
  // An explicit denominator reserves unearned readiness for burn. Never renormalize the measured subset.
  if (capacityScale !== undefined && (!Number.isSafeInteger(capacityScale) || capacityScale <= 0 || BigInt(capacityScale) < totalScore))
    throw Error('Invalid capacity denominator');
  const denominator = capacityScale === undefined ? totalScore : BigInt(capacityScale);
  let burned = pool;
  let withheld = 0n;
  let identityWithheld = 0n;
  let identityRedistributed = 0n;
  const weights: { hotkey: string; weight: number }[] = [];
  const accounts: RewardAccount[] = [];
  const bases = shares.map(i => {
    const original = denominator ? (capacityBudget * i.score) / denominator : 0n;
    const verified = identity?.get(i.hotkey);
    if (verified && (!Number.isSafeInteger(verified.total) || verified.total<=0 || !Number.isSafeInteger(verified.eligible) || verified.eligible<0 || verified.eligible>verified.total))
      throw Error('Invalid capacity identity samples');
    const earned = identity ? (verified ? original * BigInt(verified.eligible) / BigInt(verified.total) : 0n) : original;
    identityWithheld += original - earned;
    return {i,earned,qualifies:!!verified&&verified.eligible===verified.total};
  });
  const eligibleBase = bases.reduce((n,b)=>n+(b.qualifies?b.earned:0n),0n);
  let unallocated = pool;
  const earnedAmounts = bases.map(({i,earned,qualifies}) => {
    // Reallocate only the identity-withheld reserve, never missing capacity, usage,
    // version penalties or recovered debt. Recipients must be fully identity-eligible.
    const bonus=redistributeIdentity&&qualifies&&eligibleBase>0n ? identityWithheld*earned/eligibleBase : 0n;
    identityRedistributed+=bonus;
    let base=earned+bonus;
    let usage = totalDue > usageBudget ? (i.due * usageBudget) / totalDue : i.due;
    const counts = samples.get(i.hotkey);
    if (counts?.outdated) {
      // Apply the 50% cut only to evidenced old-version time. Store net usage for refunds.
      const denominator = 2n * BigInt(counts.outdated + counts.current + counts.unknown);
      const baseCut = base * BigInt(counts.outdated) / denominator;
      const usageCut = usage * BigInt(counts.outdated) / denominator;
      base -= baseCut;
      usage -= usageCut;
      withheld += baseCut + usageCut;
    }
    unallocated -= base + usage;
    return {i, base, usage};
  });
  if (rolloverScores) {
    for (const key of rolloverScores.keys())
      if (!seen.has(key) || key === owner) throw Error('Invalid rollover recipient');
  }
  // Recovered refund debt is owed back and never enters the unused budget.
  const bonuses = rolloverScores ? splitCapacityRemainder(unallocated, rolloverScores) : new Map<string, bigint>();
  let capacityRollover = 0n;
  for (const earned of earnedAmounts) {
    const {i, usage} = earned;
    const bonus = bonuses.get(i.hotkey) ?? 0n;
    capacityRollover += bonus;
    const base = earned.base + bonus;
    const recovered = i.debit < base + usage ? i.debit : base + usage;
    const paid = base + usage - recovered;
    accounts.push({ hotkey: i.hotkey, gross: i.cash, base, usage, recovered, debt: i.debit - recovered });
    if (paid) weights.push({ hotkey: i.hotkey, weight: Number(paid) / Number(pool) });
    burned -= paid;
  }
  if (burned) weights.push({ hotkey: owner, weight: Number(burned) / Number(pool) });
  weights.sort((a, b) => a.hotkey.localeCompare(b.hotkey));
  return { weights, accounts, burned, withheld, identityWithheld, identityRedistributed, capacityRollover };
}

export async function storeCapacityWindow(sql: SQL, w: CapacityWindow, epochMs: number, serving?: ServingWindow) {
  const slot = Math.floor(w.started / (epochMs / 4));
  let evidence: unknown = w.rates;
  if (serving || w.busyHotkeys?.length || w.unpaidBusyHotkeys?.length || w.partialVerified || (w.usable && w.cappedHotkeys?.length)) {
    evidence = {
      format: w.usable ? 'joint-full-v1' : w.partialVerified ? 'joint-partial-v1' : 'no-joint-work-v1',
      rates: w.rates,
      ...(w.busyHotkeys?.length && {paid_busy_v1:w.busyHotkeys}),
      ...(w.unpaidBusyHotkeys?.length && {unpaid_busy_v1:w.unpaidBusyHotkeys}),
      ...(serving && {serving_v1:serving}),
      ...(w.cappedHotkeys?.length && { capped_hotkeys: w.cappedHotkeys }),
    };
  }
  await sql`INSERT INTO subnet_capacity_rounds(slot,observed_at,eligible,attempted,verified,usable,rates)
    VALUES(${slot},${new Date(w.started)},${w.eligible},${w.attempted},${Object.keys(w.rates).length},${w.usable},${JSON.stringify(evidence)}::text::jsonb)
    ON CONFLICT(slot) DO NOTHING`;
}

export function minerPoolQuote(market: any, ticker: any, now: number, epochMs: number) {
  const fresh = (time: string, limit: number) =>
    Number.isFinite(Date.parse(time)) && now - Date.parse(time) >= -30000 && now - Date.parse(time) <= limit;
  const daily = Number(market.emissions?.miner_emissions_24h_tao),
    price = Number(ticker.price);
  if (
    market.netuid !== 132 ||
    market.subnet_data?.incentive_burn_mode !== 'burn' ||
    !fresh(market.warehouse_as_of_time, 900000) ||
    !Number.isFinite(daily) ||
    daily <= 0
  )
    throw Error('Tao.com: stale or invalid SN132 emissions or burn metadata');
  if (!fresh(ticker.time, 300000) || !Number.isFinite(price) || price <= 0)
    throw Error('Coinbase: stale or invalid TAO/USD ticker');
  const pool = Math.floor((daily * price * 1e6 * epochMs) / 86400000);
  if (!Number.isSafeInteger(pool) || pool <= 0) throw Error('Invalid pool valuation');
  return { daily, price, pool, owner: market.subnet_data.owner_coldkey };
}

// Pin the valuation before the earning epoch. Replays never consult a new market price.
export async function quoteNextEpoch(
  sql: SQL,
  epochMs: number,
  owner: string,
  readRegistry: () => Promise<{ uids: Record<string, number>; owners: Record<string, string> }>,
) {
  const now = Date.now(),
    epoch = Math.floor(now / epochMs) + 1,
    start = epoch * epochMs;
  if (start - now > 600000) return;
  const [exists] = await sql`SELECT 1 FROM subnet_reward_quotes WHERE epoch=${epoch}`;
  if (exists) return;
  const fetchJSON = async (url: string) => {
    const source = new URL(url).hostname;
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(5000),
        headers: { 'User-Agent': 'Kitani-SN132/1.0' },
      });
      if (!response.ok) throw Error('HTTP ' + response.status);
      return await response.json();
    } catch (e) {
      throw Error(source + ': ' + (e instanceof Error ? e.message : 'quote request failed'));
    }
  };
  const [market, ticker, registry] = await Promise.all([
    fetchJSON('https://api.tao.com/data/v1/bittensor/subnets/132'),
    fetchJSON('https://api.exchange.coinbase.com/products/TAO-USD/ticker'),
    readRegistry(),
  ]);
  const q = minerPoolQuote(market, ticker, Date.now(), epochMs);
  if (registry.uids[owner] !== 0 || registry.owners[owner] !== q.owner)
    throw Error('Burn destination must be the registered SN132 owner UID 0');
  await sql`INSERT INTO subnet_reward_quotes(epoch,pool_micro_usd,quoted_at,tao_usd,daily_miner_tao)
    SELECT ${epoch},${q.pool},clock_timestamp(),${q.price},${q.daily} WHERE clock_timestamp()<${new Date(start)} ON CONFLICT(epoch) DO NOTHING`;
}

type EpochStats = Record<string, { uptime: number; gated: boolean }>;
// V2 can reuse a real pre-epoch quote for two missed windows. Do not insert
// synthetic rows or roll a fallback forward as if it were a new observation.
export async function settlementQuote(sql: SQL, epoch: number, epochMs: number, v2From?: number) {
  const start = epoch * epochMs;
  const [direct] = await sql`SELECT * FROM subnet_reward_quotes WHERE epoch=${epoch}`;
  if (direct) {
    const time = new Date(direct.quoted_at).getTime();
    return time >= start - 600000 && time < start ? direct : undefined;
  }
  if (v2From === undefined || epoch <= v2From) return;
  const [prior] = await sql`SELECT q.*, e.payload::jsonb->'rewards' AS signed_rewards
    FROM subnet_reward_quotes q LEFT JOIN subnet_epochs e ON e.epoch=q.epoch
    WHERE q.epoch BETWEEN ${Math.max(v2From,epoch-2)} AND ${epoch-1}
    ORDER BY q.epoch DESC LIMIT 1`;
  if (!prior) return;
  const sourceStart = Number(prior.epoch) * epochMs;
  const time = new Date(prior.quoted_at).getTime();
  const signed = prior.signed_rewards;
  if (!(time >= sourceStart - 600000 && time < sourceStart) ||
      signed?.allocation_basis !== 'emissions_v2' || signed.quote_fallback ||
      signed.pool_micro_usd !== Number(prior.pool_micro_usd) || Date.parse(signed.quoted_at) !== time) return;
  return prior;
}

export async function rewardSettlement(
  sql: SQL,
  epoch: number,
  epochMs: number,
  owner: string,
  stats: EpochStats,
  apply: boolean,
  samples = new Map<string, VersionCounts>(),
  transition?: Transition,
  selfLinkedJobs: readonly string[] = [],
  identity?: IdentitySamples,
  paidRosterFrom?: number,
  identityRedistributeFrom?: number,
  capacityRolloverFrom?: number,
  v2From?: number,
) {
  const start = new Date(epoch * epochMs),
    end = new Date((epoch + 1) * epochMs);
  const quote = await settlementQuote(sql, epoch, epochMs, v2From);
  if (!quote) throw Error('reward_pool_quote_unavailable');
  // The v2 summary is a superset in the signed JSON; keep the v1 return type for existing callers.
  if (v2From !== undefined && epoch >= v2From) return (await settleV2(sql, epoch, epochMs, owner, stats, apply, samples, transition, selfLinkedJobs, v2From, quote)) as never;
  const windows: RewardWindowRow[] = await sql`SELECT slot,eligible,attempted,verified,usable,rates FROM subnet_capacity_rounds
    WHERE slot>=${(epoch - 1) * 4} AND slot<${epoch * 4} ORDER BY slot`;
  const usable = windows.filter(w => w.usable);
  const capacity = new Map<string, number>();
  let scale: number | undefined;
  let provisional: { readiness_groups: number; measured_groups: number; measured_miners: number; measured_windows: number; measured_fraction_of_capacity: number } | undefined;
  let fairSummary: {fair_from_epoch:number;fair_status:string;fair_eligible:number;fair_covered:number;
    fair_serving_windows:number;allocation_basis?:string} | undefined;
  let paidSummary: {allocation_basis?:string;paid_roster_status:string;paid_roster_epoch:number;paid_positions:number;paid_units:number;target_units:number;paid_roster_blockers:string[]} | undefined;
  const rolloverActive = capacityRolloverFrom !== undefined && epoch >= capacityRolloverFrom;
  let measuredScores: ReadonlyMap<string, number> = new Map();
  let rolloverBasis = 'joint_gpu_work';
  let usePaidRoster=false;
  if(paidRosterFrom!==undefined&&epoch>=paidRosterFrom) {
    const published=await readRoster(sql,epoch,epochMs);
    const plan=published??planRoster(epoch,[],epoch*epochMs);
    if(!plan||!transition)throw Error('paid_roster_unavailable');
    const readiness=rosterReadiness(plan);usePaidRoster=readiness.ready;
    if(usePaidRoster) {
      const {owners}=readinessShares(transition.checks,stats,owner,transition.persons);
      const paid=rosterCapacity(plan,stats,owners);scale=paid.scale;
      measuredScores = paid.scores;
      rolloverBasis = 'paid_positions';
      for(const [key,score] of paid.scores)capacity.set(key,score);
    }
    paidSummary={...(usePaidRoster?{allocation_basis:'paid_positions_v1'}:{}),paid_roster_status:usePaidRoster?'active':published?'waiting_for_coverage':'no_announced_assignment',paid_roster_epoch:epoch,paid_positions:plan.members.length,paid_units:plan.filledUnits,target_units:plan.totalUnits,paid_roster_blockers:readiness.blockers};
  }
  if(!usePaidRoster && transition && epoch >= transition.from) {
    const { shares, groups, owners } = readinessShares(transition.checks, stats, owner, transition.persons);
    const blend = transitionCapacity({epoch, from: transition.from, epochMs, readiness: shares, owners, stats, windows, owner});
    scale = blend.scale;
    let scores=blend.scores;
    measuredScores = blend.measuredScores;
    provisional = {readiness_groups: groups, measured_groups: blend.measuredGroups, measured_miners: blend.measuredMiners, measured_windows: blend.measuredWindows, measured_fraction_of_capacity: blend.measuredFraction};
    if (transition.fairFrom && epoch>=transition.fairFrom) {
      const profiles=await loadFairProfiles(sql,epoch);
      const fair=fairScores(profiles,stats,owners,owner,scores);
      fairSummary={fair_from_epoch:transition.fairFrom, fair_status:'awaiting_matched_serving_evidence',
        fair_eligible:fair.eligible,fair_covered:fair.covered,fair_serving_windows:profiles.rounds};
      if (fair.scores) {
        scores=fair.scores;
        if (rolloverActive) {
          // A matched group's awarded share is already divided by measured serving
          // capacity. For uncovered miners use only the joint-work score.
          const verified = new Map(blend.measuredScores);
          for (const key of profiles.combined.keys()) {
            const score = fair.scores.get(key);
            if (score) verified.set(key, score);
          }
          measuredScores = fair.full ? fair.scores : verified;
          rolloverBasis = fair.full ? 'matched_serving' : 'joint_gpu_work_and_matched_serving';
        }
        fairSummary.fair_status=fair.full?'active':'partial';
        fairSummary.allocation_basis=fair.full?'matched_serving_v1':'partial_matched_serving_v1';
        if (fair.full) provisional=undefined;
      }
    }
    for (const [key,score] of scores) capacity.set(key,score);
  } else if(!usePaidRoster) {
    if (usable.length < 2) throw Error('reward_capacity_coverage_unavailable');
    const scores = new Map<string, { rate: number; n: number }>();
    for (const w of usable)
      for (const [key, rate] of Object.entries(fullWindowRates(w.rates) as Record<string, number>)) {
        if (!Number.isFinite(rate) || rate <= 0) throw Error('invalid_verified_capacity');
        const s = scores.get(key) ?? { rate: 0, n: 0 };
        s.rate += rate;
        s.n++;
        scores.set(key, s);
      }
    if (![...scores.values()].some((s) => s.n >= 2)) throw Error('reward_capacity_coverage_unavailable');
    for (const [k, s] of scores)
      if (stats[k] && !stats[k].gated && s.n >= 2)
        capacity.set(k, Math.floor((s.rate / usable.length) * stats[k].uptime * 1e6));
  }
  const [prior] = apply
    ? await sql`SELECT epoch FROM subnet_epochs WHERE payload::jsonb->>'scoring'='capacity_v3' ORDER BY epoch DESC LIMIT 1`
    : [];
  if (prior && Number(prior.epoch) >= epoch) throw Error('reward_epoch_superseded');
  const reversalStart = prior ? new Date((Number(prior.epoch) + 1) * epochMs) : start;
  // Price a reversal at the fraction actually credited in its original signed epoch.
  const money = await sql`WITH amounts AS (
    SELECT s.hotkey,f.delta,floor(extract(epoch FROM f.funded_at)*1000/${epochMs})::bigint original_epoch
    FROM subnet_funding_events f JOIN subnet_served s ON s.job_id=f.job_id JOIN jobs j ON j.id=f.job_id
    WHERE f.occurred_at>=${reversalStart} AND f.occurred_at<${end} AND j.status='completed' AND coalesce(j.provider_earnings_usd,0)=0
      -- Self traffic (the paying account is linked to the serving miner) earns no usage credit.
      -- Reversals must still recover credit awarded before a wallet link was discovered.
      AND (f.job_id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(selfLinkedJobs)}::text::jsonb))
        OR (f.delta<0 AND f.funded_at<${start}))
  ) SELECT a.hotkey,coalesce(sum(a.delta) FILTER(WHERE original_epoch=${epoch}),0)::text cash,
    round(coalesce(sum(-a.delta::numeric*p.usage_value/nullif(p.gross_cash,0)) FILTER(WHERE a.delta<0 AND original_epoch<${epoch}),0))::text AS reversal
    FROM amounts a LEFT JOIN subnet_reward_accounts p ON p.hotkey=a.hotkey AND p.epoch=a.original_epoch
    GROUP BY a.hotkey`;
  const inputs = new Map<string, RewardInput>();
  function input(hotkey: string) {
    let i = inputs.get(hotkey);
    if (!i) {
      i = { hotkey, capacity: 0, cash: 0n, debit: 0n };
      inputs.set(hotkey, i);
    }
    return i;
  }
  for (const [key, score] of capacity) input(key).capacity = score;
  for (const m of money) {
    const i = input(m.hotkey);
    if (stats[m.hotkey] && !stats[m.hotkey].gated) i.cash = BigInt(m.cash);
    i.debit = BigInt(m.reversal);
  }
  if (prior) {
    const debts =
      await sql`SELECT hotkey,debt_micro_usd FROM subnet_reward_accounts WHERE epoch=${prior.epoch} AND debt_micro_usd>0`;
    for (const d of debts) input(d.hotkey).debit += BigInt(d.debt_micro_usd);
  }
  let rolloverScores: Map<string, number> | undefined;
  if (rolloverActive) {
    if (!transition || epoch < transition.from) throw Error('Capacity rollover requires an active reward transition');
    const approved = capacityIdentitySamples(transition.checks, true);
    rolloverScores = new Map();
    for (const [key, score] of measuredScores) {
      const id = approved.get(key), version = samples.get(key);
      if (key === owner || !id || id.eligible !== id.total || !version || version.current !== id.total ||
          version.outdated || version.unknown || score <= 0) continue;
      input(key);
      rolloverScores.set(key, score);
    }
  }
  const reallocateIdentity = !usePaidRoster && identityRedistributeFrom!==undefined && epoch>=identityRedistributeFrom;
  const pool = BigInt(quote.pool_micro_usd),
    result = allocateRewards(pool, [...inputs.values()], owner, samples, scale, identity, reallocateIdentity, rolloverScores);
  if (apply && result.accounts.length) {
    const rows = result.accounts.map((a) => ({
      epoch,
      hotkey: a.hotkey,
      gross_cash: a.gross.toString(),
      usage_value: a.usage.toString(),
      debt_micro_usd: a.debt.toString(),
    }));
    await sql`INSERT INTO subnet_reward_accounts ${sql(rows)}`;
  }
  const totals = result.accounts.reduce(
    (t, a) => ({
      capacity: t.capacity + a.base,
      usage: t.usage + a.usage,
      recovered: t.recovered + a.recovered,
    }),
    { capacity: 0n, usage: 0n, recovered: 0n },
  );
  return {
    weights: result.weights,
    summary: {
      pool_micro_usd: Number(pool),
      capacity_micro_usd: Number(totals.capacity),
      usage_micro_usd: Number(totals.usage),
      recovered_micro_usd: Number(totals.recovered),
      burn_micro_usd: Number(result.burned),
      identity_withheld_micro_usd: Number(result.identityWithheld),
      ...(reallocateIdentity ? {identity_redistribution_from_epoch:identityRedistributeFrom,identity_redistributed_micro_usd:Number(result.identityRedistributed)} : {}),
      version_withheld_micro_usd: Number(result.withheld),
      ...(rolloverScores ? {
        capacity_rollover_from_epoch: capacityRolloverFrom,
        capacity_rollover_basis: rolloverBasis,
        capacity_rollover_eligible: rolloverScores.size,
        capacity_rollover_micro_usd: Number(result.capacityRollover),
        capacity_rollover_status: rolloverScores.size ? 'verified_capacity' : 'no_eligible_capacity',
      } : {}),
      capacity_windows: usable.length,
      ...(provisional ? { allocation_basis: 'readiness_to_measured_v1', ...provisional } : {}),
      capacity_epoch: usePaidRoster ? epoch : epoch - 1,
      ...fairSummary,
      ...paidSummary,
      quoted_at: new Date(quote.quoted_at).toISOString(),
    },
  };
}

type Transition = { seatCheck?: SeatCheck; from: number; fairFrom?: number; checks: Parameters<typeof readinessShares>[0]; persons?: ReadonlyMap<string, string> };

/**
 * v2 (docs/PAID-CAPACITY.md): 75% capacity to demand-sized roster positions with 72-hour uptime vesting,
 * 25% traffic at 70% of customer-capped funded cash, leftover to roster capacity. Only penalties burn.
 */
async function settleV2(sql: SQL, epoch: number, epochMs: number, owner: string, stats: EpochStats, apply: boolean,
  samples: Map<string, VersionCounts>, transition: Transition | undefined, selfLinkedJobs: readonly string[], v2From: number, quote: any) {
  if (!transition) throw Error('paid_roster_unavailable');
  const start = new Date(epoch * epochMs), end = new Date((epoch + 1) * epochMs);
  const plan = await rosterForEpoch(sql, epoch, epochMs, v2From);
  if (!plan) throw Error('paid_roster_unavailable');
  const {owners} = readinessShares(transition.checks, stats, owner, transition.persons);
  // Credited units are capped by the latest conclusive load test that finished before the epoch closed.
  const [tested] = await sql`SELECT to_regclass('subnet_load_tests') IS NOT NULL AS ok`;
  const proven = tested?.ok ? await provenAt(sql, end.getTime()) : undefined;
  const {scores, scale} = rosterScoresV2(plan, stats, owners, proven);
  const credited = [...scores.keys()].reduce((n, h) => n + Math.min(plan.members.find(m => m.hotkey === h)!.units, proven?.get(`${h}|${plan.members.find(m => m.hotkey === h)!.model}`)?.units ?? Infinity), 0);
  // ZDR positions keep only the share of samples with explicit identity and agreement evidence.
  const approved = capacityIdentitySamples(transition.checks, true);
  const identity = new Map<string, {eligible: number; total: number}>();
  for (const m of plan.members) if (m.tier === 'zdr') identity.set(m.hotkey, approved.get(m.hotkey) ?? {eligible: 0, total: 1});
  const [prior] = apply ? await sql`SELECT epoch FROM subnet_epochs WHERE payload::jsonb->>'scoring'='capacity_v3' ORDER BY epoch DESC LIMIT 1` : [];
  if (prior && Number(prior.epoch) >= epoch) throw Error('reward_epoch_superseded');
  const reversalStart = prior ? new Date((Number(prior.epoch) + 1) * epochMs) : start;
  const money = await sql`WITH amounts AS (
    SELECT s.hotkey,f.delta,floor(extract(epoch FROM f.funded_at)*1000/${epochMs})::bigint original_epoch,
      coalesce('user:'||k.user_id,'key:'||j.api_key_id) customer
    FROM subnet_funding_events f JOIN subnet_served s ON s.job_id=f.job_id JOIN jobs j ON j.id=f.job_id LEFT JOIN api_keys k ON k.id=j.api_key_id
    WHERE f.occurred_at>=${reversalStart} AND f.occurred_at<${end} AND j.status='completed' AND coalesce(j.provider_earnings_usd,0)=0
      AND (f.job_id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(selfLinkedJobs)}::text::jsonb))
        OR (f.delta<0 AND f.funded_at<${start}))
  ) SELECT a.hotkey,a.customer,coalesce(sum(a.delta) FILTER(WHERE original_epoch=${epoch}),0)::text cash,
    round(coalesce(sum(-a.delta::numeric*p.usage_value/nullif(p.gross_cash,0)) FILTER(WHERE a.delta<0 AND original_epoch<${epoch}),0))::text AS reversal
    FROM amounts a LEFT JOIN subnet_reward_accounts p ON p.hotkey=a.hotkey AND p.epoch=a.original_epoch
    GROUP BY a.hotkey,a.customer`;
  // No single customer counts for more than 25% of the counted funded cash of qualifying miners.
  const spend = new Map<string, number>();
  for (const m of money) if (stats[m.hotkey] && !stats[m.hotkey].gated && BigInt(m.cash) > 0n) spend.set(m.customer, (spend.get(m.customer) ?? 0) + Number(m.cash));
  const limit = customerLimit([...spend.values()]);
  const cash = new Map<string, bigint>(), raw = new Map<string, bigint>(), debit = new Map<string, bigint>();
  for (const m of money) {
    debit.set(m.hotkey, (debit.get(m.hotkey) ?? 0n) + BigInt(m.reversal));
    if (!stats[m.hotkey] || stats[m.hotkey].gated) continue;
    const c = BigInt(m.cash), total = spend.get(m.customer) ?? 0;
    raw.set(m.hotkey, (raw.get(m.hotkey) ?? 0n) + (c > 0n ? c : 0n));
    const counted = c > 0n && total > limit ? BigInt(Math.floor(Number(c) * limit / total)) : c;
    cash.set(m.hotkey, (cash.get(m.hotkey) ?? 0n) + counted);
  }
  if (prior) for (const d of await sql`SELECT hotkey,debt_micro_usd FROM subnet_reward_accounts WHERE epoch=${prior.epoch} AND debt_micro_usd>0`)
    debit.set(d.hotkey, (debit.get(d.hotkey) ?? 0n) + BigInt(d.debt_micro_usd));
  const keys = new Set([...cash.keys(), ...debit.keys()]);
  const inputs = [...keys].map(hotkey => ({hotkey, cash: (cash.get(hotkey) ?? 0n) > 0n ? cash.get(hotkey)! : 0n, debit: debit.get(hotkey) ?? 0n}));
  // Vesting: pending balances after the previous v2 epoch, and outage history from signed epochs.
  const vestEpochs = epochsFor(V2.vestMs, epochMs);
  const pending = new Map<string, bigint>(), launchPending = new Map<string,bigint>();
  // A published term keeps its enrollment conditions through its last epoch.
  // A missed publication must not extend the offer indefinitely.
  const intro = plan.targets.find(t => t.model === DS1214 && t.tier === 'open' && t.launchStartedAt !== undefined);
  const launchMembers = new Set(intro && epoch === plan.epoch ? plan.members.filter(m=>m.model===DS1214 && m.tier==='open').map(m=>m.hotkey) : []);
  const launch = {members: launchMembers, pending:launchPending, vestEpochs:epochsFor(DS_LAUNCH.vestMs,epochMs)};
  for (const r of await sql`SELECT hotkey,pending_micro_usd,launch_pending_micro_usd FROM subnet_capacity_vesting
      WHERE epoch=(SELECT max(epoch) FROM subnet_capacity_vesting WHERE epoch<${epoch}) AND pending_micro_usd>0`) {
    pending.set(r.hotkey, BigInt(r.pending_micro_usd));
    if (BigInt(r.launch_pending_micro_usd)>0n) launchPending.set(r.hotkey,BigInt(r.launch_pending_micro_usd));
  }
  const lookback=transition.seatCheck ? vestEpochs+epochsFor(86_400_000,epochMs) : vestEpochs-1;
  const reviewed=new Set<string>();
  const signedHistory=await readVestingHistory(sql,epoch,lookback,undefined,reviewed);
  const history=signedHistory.slice(0,vestEpochs-1);
  const streaks = new Map<string, number>();
  const streak = (h: string) => { let n = streaks.get(h); if (n === undefined) streaks.set(h, n = cleanStreak(h, stats, history)); return n; };
  let protection: Awaited<ReturnType<typeof lockedSeats>>;
  if(apply && transition.seatCheck && proven && history.length===vestEpochs-1 && history.every(Boolean)) {
    // Optional protection must never interrupt ordinary settlement.
    await sql`SAVEPOINT incoming_seats`;
    try {
      protection=await lockedSeats(sql,plan,epoch,epochMs,v2From,(m,registered,locked)=>{
        const h=m.hotkey, s=stats[h], v=samples.get(h), id=approved.get(h);
        const test=proven.get(h+'|'+m.model);
        const required=vestEpochs+epoch-Math.floor(locked/epochMs);
        if(required>signedHistory.length || !signedHistory.slice(0,required).every(r=>
          r?.[h] && !r[h].gated && r[h].uptime>=V2.outageUptime)) return false;
        return h!==owner && s?.uptime===1 && !s.gated && owners.get(h)===m.owner &&
          streak(h)>=vestEpochs && !!v?.current && !v.unknown && !v.outdated &&
          !!test && test.units>=m.units && test.hardware===hardwareKey(registered,m.gpus) &&
          (m.tier!=='zdr' || (!!id?.total && id.eligible===id.total)) && transition.seatCheck!(m);
      },Date.now(),'settle');
    } catch {
      await sql`ROLLBACK TO SAVEPOINT incoming_seats`;
      console.warn('seat_protection_unavailable');
    }
    await sql`RELEASE SAVEPOINT incoming_seats`;
  }
  let vacancies:VacancySeat[]=[];
  if(protection && transition && reviewed.size && start.getTime()>=POLICY_START) {
    await sql`SAVEPOINT reviewed_vacancies`;
    try {
      const seats=await reviewedVacancies(sql,plan,protection,reviewed,epochMs);
      // Require the current release and the same bound owner on every probe,
      // even during a grace period for older releases on ordinary seats.
      vacancies=seats.filter(m=>{
        const probes=transition.checks.filter(c=>c.hotkey===m.hotkey && c.kind==='liveness');
        const prefix='miner_version='+STABLE.version+';readiness_v1='+m.owner+',';
        return probes.length>0 && probes.every(c=>c.ok && c.detail?.startsWith(prefix));
      });
    } catch {
      await sql`ROLLBACK TO SAVEPOINT reviewed_vacancies`;
      console.warn('reviewed_vacancies_unavailable');
    }
    await sql`RELEASE SAVEPOINT reviewed_vacancies`;
  }
  const result = allocateV2({ vacancies, protection:protection?.protect ? protection.keys : undefined, epoch, vacancyScale:start.getTime()>=POLICY_START ? (plan.totalUnits-plan.filledUnits)*1e6 : 0, pool: BigInt(quote.pool_micro_usd), owner, scale, scores, inputs, samples, identity, pending, streak, vestEpochs, launch});
  if (apply) {
    const rows = result.accounts.filter(a => a.gross || a.usage || a.debt || raw.get(a.hotkey)).map(a => ({
      epoch, hotkey: a.hotkey, gross_cash: (raw.get(a.hotkey) ?? 0n).toString(),
      usage_value: (a.usage > (raw.get(a.hotkey) ?? 0n) ? raw.get(a.hotkey) ?? 0n : a.usage).toString(), debt_micro_usd: a.debt.toString()}));
    if (rows.length) await sql`INSERT INTO subnet_reward_accounts ${sql(rows)}`;
    const vesting = result.accounts.filter(a => a.pending || a.released || a.forfeited).map(a => ({epoch, hotkey: a.hotkey,
      pending_micro_usd: a.pending.toString(), launch_pending_micro_usd:a.launchPending.toString(), released_micro_usd: a.released.toString(), forfeited_micro_usd: a.forfeited.toString()}));
    if (vesting.length) await sql`INSERT INTO subnet_capacity_vesting ${sql(vesting)}`;
  }
  const n = (x: bigint) => Number(x);
  const capacity = result.accounts.reduce((t, a) => t + a.base, 0n);
  const extra=result.vacancyAwards.reduce((n,m)=>n+m.units,0);
  return {
    weights: result.weights,
    summary: {
      pool_micro_usd: n(BigInt(quote.pool_micro_usd)),
      capacity_micro_usd: n(capacity),
      usage_micro_usd: n(result.usage),
      recovered_micro_usd: n(result.recovered),
      burn_micro_usd: n(result.burned),
      identity_withheld_micro_usd: n(result.identityCut),
      version_withheld_micro_usd: n(result.withheld),
      allocation_basis: 'emissions_v2',
      v2_from_epoch: v2From,
      paid_roster_status: 'active',
      paid_roster_policy: V2_POLICY,
      paid_roster_epoch: plan.epoch,
      paid_positions: plan.members.length+result.vacancyAwards.length,
      paid_units: plan.filledUnits+extra,
      load_tested_units: credited+extra,
      ...(result.filledAmount ? {vacancy_fill:{term:protection!.term,hotkeys:result.vacancyAwards.map(m=>m.hotkey),
        units:extra,micro_usd:n(result.filledAmount),awards:result.vacancyAwards}} : {}),
      target_units: plan.totalUnits,
      capacity_credit_micro_usd: n(result.credit),
      capacity_vested_micro_usd: n(result.vested),
      capacity_released_micro_usd: n(result.released),
      capacity_pending_micro_usd: n(result.pending),
      capacity_forfeited_micro_usd: n(result.forfeited),
      ...(result.vacancyBurn>0n ? {vacancy_burn_micro_usd:n(result.vacancyBurn)} : {}),
      ...(result.protectedAmount ? {seat_protection:{term:protection!.term,hotkeys:result.protectedKeys,
        micro_usd:n(result.protectedAmount)}} : {}),
      ...(result.policyBurn > 0n ? {leftover_burn_micro_usd: n(result.policyBurn)} : {}),
      leftover_to_roster_micro_usd: n(result.leftover),
      leftover_recipients: result.leftoverRecipients,
      leftover_position_cap: Number(V2.rolloverCapPercent) / 100,
      leftover_unallocated_micro_usd: n(result.unallocatedRollover),
      vesting_epochs: vestEpochs,
      ...(launchMembers.size ? {deepseek_launch_vesting_epochs: launch.vestEpochs, deepseek_launch_members:launchMembers.size} : {}),
      customer_cap: limit === Infinity ? null : Math.round(limit),
      capacity_epoch: epoch,
      ...(Number(quote.epoch) === epoch ? {} : {quote_fallback: {source_epoch: Number(quote.epoch), reason: 'missing_pre_epoch_quote'}}),
      quoted_at: new Date(quote.quoted_at).toISOString(),
    },
  };
}
