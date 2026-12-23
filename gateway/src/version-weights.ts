export const MINIMUM_REWARD_VERSION = '0.2.5';
export const OUTDATED_FACTOR = 0.5;

// Official miner releases use a numeric three-part version. Store only this bounded field.
const release = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
export function versionEvidence(version: unknown): string | undefined {
  return typeof version === 'string' && release.test(version) ? 'miner_version=' + version : undefined;
}

export interface VersionPolicy { from: number; verifyBurn: () => Promise<number> }
export function versionPolicy(setting: string | undefined, verifyBurn: () => Promise<number>): VersionPolicy | undefined {
  if (!setting) return;
  if (!/^[1-9]\d{0,8}$/.test(setting)) throw Error('Invalid KITANI_MINER_VERSION_FROM_EPOCH');
  return { from: Number(setting), verifyBurn };
}

type Sample = { hotkey: string; kind: string; ok: boolean; detail?: string | null };
export type VersionCounts = { outdated: number; current: number; unknown: number; rolloutCut?: number };

export function countVersionSamples(checks: Sample[], target?:{version:string;cut:number}) {
  const samples = new Map<string, VersionCounts>();
  for (const c of checks) {
    if (c.kind !== 'liveness' || !c.ok) continue;
    const counts = samples.get(c.hotkey) ?? { outdated: 0, current: 0, unknown: 0 };
    // Read both historical version-only details and the gateway's appended readiness observations.
    const field = c.detail?.split(';readiness_v1=', 1)[0];
    const version = field?.startsWith('miner_version=') ? field.slice('miner_version='.length) : '';
    if (target?.cut) {
      counts.rolloutCut = target.cut;
      if (version===target.version) counts.current++;
      else counts.outdated++;
    } else if (!release.test(version)) counts.unknown++;
    else if (Bun.semver.order(version, MINIMUM_REWARD_VERSION) < 0) counts.outdated++;
    else counts.current++;
    samples.set(c.hotkey, counts);
  }
  return samples;
}

export function versionAdjustment(weights: { hotkey: string; weight: number }[], samples: Map<string, VersionCounts>, burn: string) {
  const adjusted = new Map<string, number>();
  let withheld = 0;
  for (const { hotkey, weight } of weights) {
    const s = samples.get(hotkey);
    const cut = hotkey !== burn && s?.outdated ? weight * (1 - OUTDATED_FACTOR) * (s.outdated / (s.outdated + s.current + s.unknown)) : 0;
    adjusted.set(hotkey, weight - cut);
    withheld += cut;
  }
  if (withheld) adjusted.set(burn, (adjusted.get(burn) ?? 0) + withheld);
  return { withheld, weights: [...adjusted].map(([hotkey, weight]) => ({ hotkey, weight })).sort((a,b) => a.hotkey.localeCompare(b.hotkey)) };
}

export async function verifyBurnDestination(owner: string, netuid: number, snapshot: { uids: Record<string, number>; owners: Record<string, string>; block: number }) {
  if (netuid !== 132 || !owner || snapshot.uids[owner] !== 0) throw Error('Miner version burn destination is not SN132 UID 0');
  const response = await fetch('https://api.tao.com/data/v1/bittensor/subnets/132', {signal: AbortSignal.timeout(5000)});
  if (!response.ok) throw Error('SN132 burn-mode check unavailable');
  const market = await response.json();
  const age = Date.now() - Date.parse(market.warehouse_as_of_time);
  if (market.netuid !== 132 || market.subnet_data?.incentive_burn_mode !== 'burn' ||
      !market.subnet_data.owner_coldkey || market.subnet_data.owner_coldkey !== snapshot.owners[owner] ||
      !Number.isFinite(age) || age < -30_000 || age > 15 * 60_000)
    throw Error('Cannot verify the configured SN132 burn destination');
  return snapshot.block;
}
