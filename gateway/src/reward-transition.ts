import { GPU_WORK_MAX_PRODUCTS, GPU_WORK_MS } from './gpu-work';

const SCALE = 1_000_000_000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface RewardWindowRow {
  slot: number | string | bigint;
  eligible: number;
  attempted: number;
  verified: number;
  usable: boolean;
  rates: unknown;
}

interface TransitionInput {
  epoch: number;
  from: number;
  epochMs: number;
  readiness: ReadonlyMap<string, number>;
  owners: ReadonlyMap<string, string>;
  stats: Record<string, { uptime: number; gated: boolean }>;
  windows: readonly RewardWindowRow[];
  owner: string;
}

// Historical full windows are flat maps. New capped full windows also record which
// proofs reached the ceiling, even if network delay put the recorded rate below it.
export function fullWindowRates(stored: unknown): unknown {
  if (stored && typeof stored === 'object' && 'format' in stored && stored.format === 'joint-full-v1')
    return 'rates' in stored ? stored.rates : undefined;
  return stored;
}

function verifiedRates(row: RewardWindowRow, from: number): [string, number][] | undefined {
  const { eligible, attempted, verified, usable } = row;
  if (!Number.isInteger(eligible) || !Number.isInteger(attempted) || !Number.isInteger(verified) ||
      eligible > 256 || attempted > eligible || verified > attempted || verified < 2 ||
      !row.rates || typeof row.rates !== 'object' || Array.isArray(row.rates)) return;
  const fullCoverage = verified * 3 >= eligible * 2;
  if (usable !== fullCoverage) return;
  let rates: unknown = fullWindowRates(row.rates);
  if (!usable) {
    // A legacy recorder may have been rolled back into service after activation.
    // Untagged partials can contain local failures regardless of their timestamp.
    if (Number(row.slot) < from * 4 || !('format' in row.rates) || row.rates.format !== 'joint-partial-v1' ||
        !('rates' in row.rates)) return;
    rates = row.rates.rates;
  }
  if (!rates || typeof rates !== 'object' || Array.isArray(rates)) return;
  const entries = Object.entries(rates);
  const ceiling = GPU_WORK_MAX_PRODUCTS * 1000 / GPU_WORK_MS;
  if (entries.length !== verified || entries.some(([key, rate]) =>
    !key || typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || rate > ceiling)) return;
  return entries;
}

/** Absolute shares of the 75% pool in billionths. The caller burns all unearned shares. */
export function transitionCapacity({ epoch, from, epochMs, readiness, owners, stats, windows, owner }: TransitionInput) {
  if (!owner || !Number.isSafeInteger(epoch) || !Number.isSafeInteger(from) || from <= 0 || epoch < from ||
      !Number.isSafeInteger(epochMs) || epochMs <= 0) throw Error('invalid_reward_transition');

  let readyTotal = 0;
  for (const share of readiness.values()) {
    if (!Number.isFinite(share) || share < 0 || share > 1) throw Error('invalid_readiness_share');
    readyTotal += share;
  }
  if (readyTotal > 1 + 1e-12) throw Error('invalid_readiness_total');
  const eligible = new Map<string, { coldkey: string; uptime: number }>();
  const eligibleGroups = new Set<string>();
  for (const [key, stat] of Object.entries(stats)) {
    const coldkey = owners.get(key);
    if (!coldkey || key === owner || stat.gated || !Number.isFinite(stat.uptime) || stat.uptime <= 0 || stat.uptime > 1) continue;
    eligible.set(key, { coldkey, uptime: stat.uptime });
    eligibleGroups.add(coldkey);
  }

  // The database has a unique slot. If a caller supplies a conflicting duplicate,
  // discard that slot altogether rather than choosing a result based on input order.
  const slots = new Map<number, RewardWindowRow | null>();
  for (const row of windows) {
    const slot = Number(row.slot);
    if (!Number.isSafeInteger(slot) || slot < (epoch - 1) * 4 || slot >= epoch * 4) continue;
    slots.set(slot, slots.has(slot) ? null : row);
  }
  const samples = new Map<string, { sum: number; rounds: number }>();
  let totalRate = 0;
  let measuredWindows = 0;
  for (const row of slots.values()) {
    const rates = row && verifiedRates(row, from);
    if (!rates) continue;
    // An operator with ten hotkeys cannot provide the independent second participant
    // that its one-hotkey benchmark would otherwise lack.
    const participants = new Set<string>();
    for (const [key] of rates) {
      const miner = eligible.get(key);
      if (miner) participants.add(miner.coldkey);
    }
    if (participants.size < 2) continue;
    measuredWindows++;
    for (const [key, rate] of rates) {
      const sample = samples.get(key) ?? { sum: 0, rounds: 0 };
      sample.sum += rate;
      sample.rounds++;
      samples.set(key, sample);
      totalRate += rate;
    }
  }

  // Progress belongs to distinct bound owners. Splitting a responding hotkey while
  // other owners have no samples cannot enlarge the measured budget for everybody.
  let measuredMiners = 0;
  const measuredOwners = new Set<string>();
  for (const [key, miner] of eligible) {
    if ((samples.get(key)?.rounds ?? 0) < 2) continue;
    measuredMiners++;
    measuredOwners.add(miner.coldkey);
  }
  const measuredGroups = measuredOwners.size;
  const coverage = eligibleGroups.size ? measuredGroups / eligibleGroups.size : 0;
  const measuredFraction = Math.min(1, (epoch - from) * epochMs / WEEK_MS) * coverage;
  const scores = new Map<string, number>();
  const measuredScores = new Map<string, number>();
  for (const [key, stat] of eligible) {
    const sample = samples.get(key);
    // Keep each observation on the common clock. Averaging only over a hotkey's own
    // active slots would let alternating aliases claim the same capacity more than once.
    // The raw denominator also preserves the unearned share of one-off or gated peers.
    const measured = sample && sample.rounds >= 2 ? stat.uptime * sample.sum / totalRate : 0;
    const measuredScore = Math.floor(SCALE * measured);
    if (measuredScore > 0) measuredScores.set(key, measuredScore);
    const share = (1 - measuredFraction) * (readiness.get(key) ?? 0) + measuredFraction * measured;
    const score = Math.floor(SCALE * share);
    if (score > 0) scores.set(key, score);
  }
  return { scores, measuredScores, scale: SCALE, measuredFraction, measuredMiners, measuredGroups, measuredWindows };
}
