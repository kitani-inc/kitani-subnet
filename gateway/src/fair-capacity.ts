import type { SQL } from 'bun';
import { serviceProfiles } from './serving-capacity';

export async function loadFairProfiles(db: SQL, epoch: number) {
  const rows = await db`SELECT slot,eligible,attempted,verified,usable,rates FROM subnet_capacity_rounds
    WHERE slot>=${(epoch - 4) * 4} AND slot<${epoch * 4} ORDER BY slot`;
  return serviceProfiles(rows, epoch);
}

type Stats = Record<string, { uptime: number; gated: boolean }>;

// Missing cohort coverage cannot mint a windfall for the measured minority.
// All inputs are from closed windows. The epoch's existing integrity, operator
// binding, version, funding and burn rules still apply.
export function fairScores(
  profiles: ReturnType<typeof serviceProfiles>,
  stats: Stats,
  bindings: ReadonlyMap<string, string>,
  burn: string,
  provisional?: ReadonlyMap<string, number>,
) {
  const eligible = Object.keys(stats).filter(
    (k) => k !== burn && bindings.has(k) && !stats[k].gated && stats[k].uptime > 0,
  );
  const covered = eligible.filter((k) => profiles.combined.has(k));
  const full = eligible.length > 0 && covered.length === eligible.length;
  if (!full && (!provisional || covered.length < 2))
    return { eligible: eligible.length, covered: covered.length, scores: null, full };
  const scores = new Map(full ? [] : provisional);
  // On partial coverage, move only the budget the covered cohort already earned.
  // Preserve every other miner's provisional share and the burn reserve.
  const budget = full ? 1e9 : covered.reduce((n, k) => n + (provisional?.get(k) ?? 0), 0);
  const weighted = covered.map((key) => {
    const uptime = stats[key].uptime;
    if (!Number.isFinite(uptime) || uptime > 1) throw Error('invalid_fair_capacity_uptime');
    return [key, profiles.combined.get(key)! * uptime] as const;
  });
  const denominator = full ? 1 : weighted.reduce((n, [, v]) => n + v, 0);
  for (const [key, value] of weighted) {
    scores.delete(key);
    const amount = Math.floor((budget * value) / denominator);
    if (amount > 0) scores.set(key, amount);
  }
  return { eligible: eligible.length, covered: covered.length, scores, full };
}
