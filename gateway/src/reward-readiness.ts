import { median } from './route-health';
import { versionEvidence } from './version-weights';

type Check = { hotkey: string; kind: string; ok: boolean; detail?: string | null; capacity_identity_eligible?: boolean | null };
type Stats = Record<string, { uptime: number; gated: boolean }>;

const ss58 = /^[1-9A-HJ-NP-Za-km-z]{48}$/;
const observation = /^miner_version=(?:[0-9.]{5,14}|\?);readiness_v1=([1-9A-HJ-NP-Za-km-z]{48}|-|!),(-|0|[1-9]\d{0,8})$/;

// Only the registry-bound owner and gateway-measured elapsed milliseconds enter the
// reward evidence. Keep the existing version prefix for the independent version cut.
export function readinessEvidence(owner: string | undefined, firstMs: number | undefined, version: unknown, ownerChanged = false) {
  const boundOwner = owner !== undefined && ss58.test(owner) ? owner : '-';
  const ms = firstMs !== undefined && Number.isSafeInteger(firstMs) && firstMs >= 0 && firstMs <= 999_999_999 ? firstMs : '-';
  return (versionEvidence(version) ?? 'miner_version=?') + ';readiness_v1=' + (ownerChanged ? '!' : boundOwner) + ',' + ms;
}

/**
 * Temporary allowance for responding to scheduled gateway probes. One verified
 * person (one Sumsub identity; an unlinked coldkey counts as its own person) can earn at most one unit. Absolute shortfalls remain available to burn.
 * Does not infer GPU count, sustained throughput, or ownership from an IP.
 */
/** `persons` maps a coldkey to one verified person (one Sumsub identity): coldkeys of one person share one unit. */
export function readinessShares(checks: readonly Check[], stats: Stats, burn: string, persons?: ReadonlyMap<string, string>) {
  const observations = new Map<string, { owner?: string; conflict: boolean; ok: number; times: number[] }>();
  for (const check of checks) {
    if (check.kind !== 'liveness' || check.hotkey === burn) continue;
    const stat = stats[check.hotkey];
    if (!stat || stat.gated || !Number.isFinite(stat.uptime) || stat.uptime < 0 || stat.uptime > 1) continue;
    const match = observation.exec(check.detail ?? '');
    const owner = match?.[1] ?? '-';
    const sample = observations.get(check.hotkey) ?? { conflict: false, ok: 0, times: [] as number[] };
    if (owner === '!') sample.conflict = true;
    const bound = owner !== '-' && owner !== '!';
    if (bound) {
      if (sample.owner && sample.owner !== owner) sample.conflict = true;
      sample.owner = owner;
    }
    if (check.ok) {
      sample.ok++;
      if (bound && match && match[2] !== '-') sample.times.push(Number(match[2]));
    }
    observations.set(check.hotkey, sample);
  }

  const groups = new Map<string, { hotkey: string; score: number }[]>();
  const owners = new Map<string, string>();
  for (const [hotkey, sample] of observations) {
    if (sample.conflict || !sample.owner) continue;
    owners.set(hotkey, sample.owner);
    // uptime is successful raw probes / max(expected probes, attempted probes).
    // Adjusting for generated responses gives successful timed probes / the same denominator.
    const coverage = sample.ok > 0 ? stats[hotkey].uptime * sample.times.length / sample.ok : 0;
    const ttft = median(sample.times);
    // A single transient observation should not impose the slowest speed tier.
    // With three observations, use the median. Full speed credit at <=2s, half at >=8s.
    const speed = ttft === null || sample.times.length < 3
      ? 0.75
      : 1 - 0.5 * Math.max(0, Math.min(1, (ttft - 2_000) / 6_000));
    const group = persons?.get(sample.owner) ?? sample.owner;
    const members = groups.get(group) ?? [];
    members.push({ hotkey, score: coverage * speed });
    groups.set(group, members);
  }

  const shares = new Map<string, number>();
  for (const members of groups.values()) {
    const unit = Math.max(...members.map(m => m.score)) / groups.size;
    const total = members.reduce((sum, m) => sum + m.score, 0);
    if (total <= 0) continue;
    for (const { hotkey, score } of members) {
      if (score > 0) shares.set(hotkey, unit * score / total);
    }
  }
  return { shares, groups: groups.size, owners };
}
