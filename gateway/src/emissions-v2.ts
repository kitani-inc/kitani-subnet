/**
 * SN132 v2 miner emissions (docs/PAID-CAPACITY.md). Pure functions only: sizing, ranking,
 * incumbency, vesting and the per-epoch allocation. The database wrappers live in roster-v2.ts
 * and miner-rewards.ts. All money is integer microdollars until the final weight conversion.
 */
import { POLICY_START } from './rollout';
import { DS1214, DS_SPEC } from './deepseek1214';
import { DS_LAUNCH, inLaunch } from './deepseek-launch';
import type { VersionCounts } from './version-weights';

export const V2_POLICY = 'demand-roster-v2';
export type Tier = 'zdr' | 'open';
export const TIERS: readonly Tier[] = ['zdr', 'open'];

/** Reference concurrency per position and GPU units per position. The pay unit is the model's GPU need. */
export const MODEL_SPECS = [
  {model: 'qwen/qwen4-35b-a3b', slots: 4, gpuUnits: 1},
  {model: 'qwen/qwen4-35b-a3b-uncensored', slots: 4, gpuUnits: 1},
  {model: 'qwen/qwen4-35b-a3b-abliterated', slots: 4, gpuUnits: 1},
  {model: 'qwen/qwen3.8-27b-uncensored', slots: 4, gpuUnits: 1},
  {model: 'z-ai/glm-5.3-flash-uncensored', slots: 8, gpuUnits: 4},
] as const;

export const V2 = {
  capacityPercent: 75n,
  rolloverCapPercent: 10n,
  cashMultiplierTenths: 7n,
  /** Capacity >= 1.25 x demand, i.e. 7-day peak <= 80% of roster capacity. */
  headroom: 1.25,
  shrinkNoticeMs: 7 * 86_400_000,
  vestMs: 72 * 3_600_000,
  challengeMs: 24 * 3_600_000,
  vacancyPauseMs: 3 * 3_600_000,
  /** An epoch with liveness uptime below this, a failed integrity gate, or no liveness at all is an outage. */
  outageUptime: 0.85,
  /** p95 normalized TTFT pass/fail bar, US customers. KITANI_V2_P95_TTFT_MS overrides. */
  ttftBarMs: 6_000,
  minTimedSamples: 20,
  minRequests: 100,
  completionBarSeconds: 180,
  recoverySampleSize: 50,
} as const;

export const epochsFor = (ms: number, epochMs: number) => Math.ceil(ms / epochMs);
/** The gateway epoch (wall clock, `epochBlocks` x 12 s) in effect at an instant. */
export const epochAt = (at: string | number, epochBlocks: number) => {
  const ms = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(ms)) throw Error('invalid_time');
  return Math.floor(ms / (epochBlocks * 12_000));
};

// ---------- Demand and sizing ----------

export type Demand = {model: string; tier: Tier; p99: number; peak: number};
export type Shrink = {primary: number; reserve: number; noticedEpoch: number; effectiveEpoch: number};
export type TierTarget = {model: string; tier: Tier; primary: number; reserve: number; slots: number; gpuUnits: number; p99: number; peak: number; launchStartedAt?: number; shrink?: Shrink; reserveNotice?: {reserve:number;effectiveEpoch:number}};

/** Time-weighted p99 and peak concurrent requests over [from, to). */
export function concurrencyStats(intervals: readonly (readonly [number, number])[], from: number, to: number) {
  if (!(to > from)) return {p99: 0, peak: 0};
  const events: [number, number][] = [];
  for (const [s, e] of intervals) {
    const a = Math.max(s, from), b = Math.min(e, to);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) events.push([a, 1], [b, -1]);
  }
  // Ends sort before starts at the same instant: back-to-back requests are not concurrent.
  events.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const time = new Map<number, number>();
  let level = 0, at = from, peak = 0;
  for (const [t, d] of events) {
    if (t > at) time.set(level, (time.get(level) ?? 0) + t - at);
    at = t; level += d; peak = Math.max(peak, level);
  }
  if (to > at) time.set(level, (time.get(level) ?? 0) + to - at);
  let covered = 0;
  for (const l of [...time.keys()].sort((a, b) => a - b)) {
    covered += time.get(l)!;
    if (covered >= 0.99 * (to - from)) return {p99: l, peak};
  }
  return {p99: peak, peak};
}

/** Primary covers 1.25 x p99; primary + reserve covers 1.25 x peak. At least one of each per model and tier. */
export function requiredPositions(slots: number, p99: number, peak: number) {
  const primary = Math.max(1, Math.ceil(V2.headroom * p99 / slots - 1e-9));
  const total = Math.max(primary + 1, Math.ceil(V2.headroom * peak / slots - 1e-9));
  return {primary, reserve: total - primary};
}

/**
 * Next term's positions. Growth (7-day peak above 80% of roster capacity, or p99 above 80% of
 * primary capacity) applies at the next term. A shrink is announced in the published plan and
 * takes effect only for terms starting at least seven days after the announcement.
 */
export function sizeTargets(demand: readonly Demand[], previous: readonly TierTarget[] | undefined, epoch: number, epochMs: number, deepSeek?: {start: number; now: number}): TierTarget[] {
  const notice = epochsFor(V2.shrinkNoticeMs, epochMs);
  const specs: {model:string; slots:number; gpuUnits:number}[] = [...MODEL_SPECS];
  if (deepSeek && deepSeek.now >= deepSeek.start) specs.push({model: DS1214, slots: DS_LAUNCH.slots, gpuUnits: DS_LAUNCH.gpuUnits});
  return TIERS.flatMap(tier => specs.filter(s => s.model !== DS1214 || tier === 'open').map(spec => {
    const d = demand.find(x => x.model === spec.model && x.tier === tier) ?? {p99: 0, peak: 0};
    const want = requiredPositions(spec.slots, d.p99, d.peak);
    const base = {model: spec.model, tier, slots: spec.slots, gpuUnits: spec.gpuUnits, p99: d.p99, peak: d.peak};
    if (spec.model === DS1214 && deepSeek && inLaunch(deepSeek.start, deepSeek.now))
      return {...base, primary: DS_LAUNCH.primary, reserve: DS_LAUNCH.reserve, launchStartedAt: deepSeek.start};
    const p = previous?.find(x => x.model === spec.model && x.tier === tier);
    if (!p) return {...base, ...want};
    const due = !!p.shrink && p.shrink.effectiveEpoch <= epoch;
    const next = {primary: 0, reserve: 0};
    // During a primary shrink notice, held primaries already cover part of the peak.
    // Avoid creating extra reserves just because p99 dropped. Never cut an existing
    // position early, and re-evaluate peak coverage when primaries actually leave.
    if (epoch*epochMs >= POLICY_START && !due && p.primary> want.primary &&
        d.peak < 0.30*(p.primary+p.reserve)*spec.slots && want.reserve>p.reserve) {
      want.reserve=Math.max(p.reserve,want.primary+want.reserve-p.primary);
    }
    for (const f of ['primary', 'reserve'] as const)
      next[f] = want[f] >= p[f] ? want[f] : due ? Math.max(want[f], p.shrink![f]) : p[f];
    let shrink: Shrink | undefined;
    if (want.primary < next.primary || want.reserve < next.reserve) {
      const keep = p.shrink && !due;
      shrink = keep
        ? {primary: Math.max(p.shrink!.primary, want.primary), reserve: Math.max(p.shrink!.reserve, want.reserve), noticedEpoch: p.shrink!.noticedEpoch, effectiveEpoch: p.shrink!.effectiveEpoch}
        : {primary: want.primary, reserve: want.reserve, noticedEpoch: epoch, effectiveEpoch: epoch + notice};
      shrink.primary = Math.min(shrink.primary, next.primary);
      shrink.reserve = Math.min(shrink.reserve, next.reserve);
    }
    // A second drop during an existing notice can otherwise wait almost two
    // weeks. Give that deeper reserve reduction its own full notice period.
    let reserveNotice: TierTarget['reserveNotice'];
    if (epoch*epochMs >= POLICY_START && d.peak < 0.30*(p.primary+p.reserve)*spec.slots) {
      const prior=p.reserveNotice;
      if (prior && prior.effectiveEpoch<=epoch) {
        next.reserve=Math.min(next.reserve,Math.max(want.reserve,prior.reserve));
        if (shrink) {
          shrink.reserve=Math.min(shrink.reserve,next.reserve);
          if (shrink.primary===next.primary && shrink.reserve===next.reserve) shrink=undefined;
        }
      } else if (prior && prior.reserve>=want.reserve && prior.reserve<next.reserve) {
        reserveNotice=prior;
      }
      if (!reserveNotice && shrink && shrink.reserve>want.reserve && next.reserve>want.reserve)
        reserveNotice={reserve:want.reserve,effectiveEpoch:epoch+notice};
    }
    return {...base, ...next, ...(shrink ? {shrink} : {}), ...(reserveNotice ? {reserveNotice} : {})};
  }));
}

export const targetUnits = (targets: readonly TierTarget[]) => targets.reduce((n, t) => n + (t.primary + t.reserve) * t.gpuUnits, 0);

// ---------- Candidates, ranking and incumbency ----------

export type V2Candidate = {
  hotkey: string; owner: string; model: string; gpus: string[];
  requiredVersion?: string;
  /** One Sumsub identity. Defaults to the coldkey when no identity link is known. */
  person?: string;
  /** Current production Sumsub verification and a signed operator agreement. */
  zdr: boolean;
  openOnly?: boolean; // Roster choice only. Does not change verified routing privileges.
  /** Peak customer concurrency over 7 days (display, and confirmation of an older load test). */
  observedSlots: number; requests: number; success: number; p95Seconds: number; recentCompletionP95?: number;
  /** Highest concurrency the gateway's own load test proved on the current hardware, and the GPU-class unit ceiling. */
  provenSlots: number; ceilingUnits: number; freshLoadPass?: boolean; loadTestedAt?: string | null; loadTestReason?: string | null;
  /** Start of the counted evidence window, and whether it reaches back before a same-class re-registration. */
  /** Gateway snapshot only, never from the miner. */
  launchActive?: boolean;
  awaitingPeer?: boolean;
  trialOnly?: boolean; attempts?: number; dayCompleted?: number; concentrated?: boolean; lastCompletedAt?: string; evidenceSince?: string; evidenceCarried?: boolean;
  serviceMs?: number | null; unhealthy?: boolean; dispatchWarning?: string;
  uptime7d: number; sshPassRate: number; gpuWorkRate: number;
  ttftP95Ms: number | null; ttftMedianMs: number | null; latencyBasis: 'us' | 'all' | 'none';
  /** Display only (miner pages): Sumsub state, agreement, and whole days since the first passing active SSH check. */
  kyc?: 'verified' | 'pending' | 'none'; agreement?: boolean; sshHistoryDays?: number;
};

export const requestMinimum = (c: V2Candidate) =>
  c.model === DS1214 && (c.awaitingPeer || c.launchActive) ? DS_LAUNCH.minRequests : V2.minRequests;

export function qualification(c: V2Candidate, barMs: number = V2.ttftBarMs, retainLowDemandZdr = false): string | undefined {
  if (!c.hotkey || !c.owner || !c.gpus.length || new Set(c.gpus).size !== c.gpus.length) return 'Register distinct verified GPUs.';
  if (c.requiredVersion) return 'Update the miner connector to '+c.requiredVersion+' for paid positions.';
  if (c.unhealthy) return c.dispatchWarning ?? 'Recent dispatch failure limit exceeded.';
  if (c.model === DS1214 && c.awaitingPeer) return 'Waiting for the first independent DeepSeek load test to pass.';
  if (!retainLowDemandZdr && !(c.requests >= requestMinimum(c))) return `Accumulating eligible requests (${c.requests}/${requestMinimum(c)}).`;
  if ((!retainLowDemandZdr || (c.attempts ?? c.requests) > 0) && !(Number.isFinite(c.success) && c.success >= .99 && c.success <= 1)) return 'Completion below 99%.';
  if ((!retainLowDemandZdr || (c.attempts ?? c.requests) > 0) && !(Number.isFinite(c.p95Seconds) && c.p95Seconds > 0 && c.p95Seconds <= V2.completionBarSeconds)) return 'p95 completion time above 180 s.';
  if (!(Number.isSafeInteger(c.provenSlots) && c.provenSlots >= 1)) return 'Awaiting a passing gateway load test.';
  if (!(unitsOf(c) > 0)) return 'No unit ceiling for the verified GPU class.';
  if (c.ttftP95Ms === null) return retainLowDemandZdr && c.requests < requestMinimum(c) ? undefined : `Awaiting ${V2.minTimedSamples} timed responses for the latency bar.`;
  if (!(c.ttftP95Ms <= barMs)) return `p95 normalized TTFT ${Math.round(c.ttftP95Ms)} ms is above the ${barMs} ms bar.`;
  return undefined;
}

/** Retention only: new entrants must qualify through paid traffic. */
export function retainsLowDemandSeat(c: V2Candidate, target: TierTarget | undefined, previous: V2Roster | undefined, prior?: V2Roster) {
  if (!target || target.model !== c.model || !eligibleFor(c, target.tier)) return false;
  const seat = previous?.members.find(m => m.tier === target.tier && m.model === c.model && m.hotkey === c.hotkey &&
    m.owner === c.owner && m.gpus.length === c.gpus.length && m.gpus.every(gpu => c.gpus.includes(gpu)));
  if (!seat) return false;
  if (target.tier === 'zdr' && target.p99 === 0) return true;
  // Renewal is decided before a promoted primary gets its first day of primary traffic.
  // Only the immediately preceding published reserve assignment supplies this grace.
  const promoted = seat.role === 'primary' && seat.person === personOf(c) &&
    prior?.members.some(m => m.role === 'reserve' && m.hotkey === seat.hotkey &&
      m.model === seat.model && m.tier === seat.tier && m.owner === seat.owner && m.person === seat.person &&
      m.gpus.length === seat.gpus.length && m.gpus.every(gpu => seat.gpus.includes(gpu)));
  return (seat.role === 'reserve' || !!promoted) && c.requests < requestMinimum(c) && c.uptime7d >= .95 &&
    c.freshLoadPass === true && !c.trialOnly && c.provenSlots >= seat.slots;
}

const bucket = (x: number, scale: number) => Number.isFinite(x) ? Math.floor(Math.max(0, Math.min(1, x)) * scale + 1e-9) : 0;
/** 7-day uptime (0.1% steps), then SSH pass history (1%), then verified GPU-work rate (1%). Higher is better. */
export const rankKey = (c: V2Candidate) => [bucket(c.uptime7d, 1000), bucket(c.sshPassRate, 100), bucket(c.gpuWorkRate, 100)];
/** Strictly better on the ranking criteria. Tiebreaks never count as beating an incumbent. */
export function beats(a: V2Candidate, b: V2Candidate) {
  const x = rankKey(a), y = rankKey(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}
/** Negative when `a` ranks ahead. Ties lean toward operator diversity, then the v1 tiebreaks. */
export function compareCandidates(a: V2Candidate, b: V2Candidate, _slots?: number, held: ReadonlyMap<string, number> = new Map()) {
  const x = rankKey(a), y = rankKey(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i];
  const pa = held.get(personOf(a)) ?? 0, pb = held.get(personOf(b)) ?? 0;
  return pa - pb || unitsOf(b) - unitsOf(a) ||
    (a.serviceMs ?? Infinity) - (b.serviceMs ?? Infinity) || (a.hotkey < b.hotkey ? -1 : a.hotkey > b.hotkey ? 1 : 0);
}
export const personOf = (c: {person?: string; owner: string}) => c.person || c.owner;
const step8 = (x: number) => Math.floor(x * 8 + 1e-9) / 8;
/** Credited units for proven concurrency: gpuUnits x proven / reference concurrency, at most the GPU-class ceiling, in 1/8 steps. */
export function unitsFor(model: string, provenSlots: number, ceilingUnits: number) {
  const spec = model === DS1214 ? DS_SPEC : MODEL_SPECS.find(s => s.model === model);
  if (!spec || !(provenSlots > 0) || !(ceilingUnits > 0)) return 0;
  return step8(Math.min(ceilingUnits, spec.gpuUnits * provenSlots / spec.slots));
}
export const unitsOf = (c: V2Candidate) => unitsFor(c.model, c.provenSlots, c.ceilingUnits);
/** One member may hold all of a group's units except one reference position, so every group keeps a second holder. */
/** Credited concurrency for `units` of a group (rounded down to whole streams, at least 1). */
export const slotsFor = (t: {slots: number; gpuUnits: number}, units: number) => Math.max(1, Math.floor(units * t.slots / t.gpuUnits + 1e-9));
export const introductory = (t: TierTarget) => t.model === DS1214 && t.tier === 'open' && t.launchStartedAt !== undefined;
// One four-unit position per launch host, even if it proved more concurrency.
export const memberCap = (t: TierTarget) => introductory(t) ? t.gpuUnits : Math.max(t.gpuUnits, (t.primary + t.reserve - 1) * t.gpuUnits);
export const groupKey = (model: string, tier: Tier) => `${model}|${tier}`;
export const eligibleFor = (c: V2Candidate, tier: Tier) => tier === 'open' || (c.model !== DS1214 && c.zdr && !c.openOnly);


/** `slots` is the credited concurrency (units x reference concurrency / gpuUnits); `proven` and `ceiling` are the load-test evidence it came from. */
export type V2Member = {hotkey: string; owner: string; person: string; model: string; tier: Tier; role: 'primary' | 'reserve'; rank: number; slots: number; units: number;
  proven: number; ceiling: number; gpus: string[]; incumbent: boolean};
export type V2Roster = {policy: typeof V2_POLICY; epoch: number; preparedAt: string; targets: TierTarget[]; totalUnits: number; filledUnits: number; members: V2Member[]};

/**
 * Plan one term. Valid incumbents keep their positions; vacancies (new positions, departures,
 * failed qualification) go to the best-ranked valid candidates. A challenger replaces the
 * weakest incumbent only if `ready` says it has beaten it continuously for 24 hours.
 * One hotkey and one GPU hold at most one position. No per-operator cap.
 */
export function planRosterV2(epoch: number, targets: readonly TierTarget[], candidates: readonly V2Candidate[],
  opts: {previous?: V2Roster; prior?: V2Roster; ready?: ReadonlySet<string>; barMs?: number; now?: number} = {}): V2Roster {
  if (!Number.isSafeInteger(epoch) || epoch <= 0) throw Error('invalid_roster_epoch');
  const valid = (c: V2Candidate, t: TierTarget) => !qualification(c, opts.barMs, retainsLowDemandSeat(c,t,opts.previous,opts.prior));
  const usedKeys = new Set<string>(), usedGpus = new Set<string>(), members: V2Member[] = [];
  const free = (c: V2Candidate) => !usedKeys.has(c.hotkey) && !c.gpus.some(g => usedGpus.has(g));
  // ZDR first (it needs verified operators), then the scarcest model.
  const order = [...targets].sort((a, b) => (a.tier === b.tier ? 0 : a.tier === 'zdr' ? -1 : 1) ||
    candidates.filter(c => c.model === a.model && eligibleFor(c, a.tier) && valid(c,a)).length - candidates.filter(c => c.model === b.model && eligibleFor(c, b.tier) && valid(c,b)).length ||
    a.model.localeCompare(b.model));
  for (const t of order) {
    const fixedSeats = introductory(t), positions = t.primary + t.reserve;
    const targetU = (t.primary + t.reserve) * t.gpuUnits, primaryU = t.primary * t.gpuUnits, cap = memberCap(t);
    const pool = candidates.filter(c => c.model === t.model && eligibleFor(c, t.tier) && free(c) && valid(c,t));
    const was = new Map(opts.previous?.members.filter(m => m.model === t.model && m.tier === t.tier).map(m => [m.hotkey, m.units]));
    const held = new Map<string, number>();
    const take = (c: V2Candidate) => held.set(personOf(c), (held.get(personOf(c)) ?? 0) + 1);
    const byRank = (list: V2Candidate[]) => list.sort((a, b) => compareCandidates(a, b, t.slots));
    const limit = t.tier === 'zdr' && pool.length === 1 ? targetU : cap;
    const capacity = (c: V2Candidate) => Math.min(unitsOf(c), limit);
    const filled = (list: V2Candidate[]) => list.reduce((n, c) => n + capacity(c), 0);
    // Reserve previously credited units first. Otherwise a large vacancy filler
    // can crowd out a valid incumbent now or by expanding at the next renewal.
    const chosen: V2Candidate[] = [];
    let retained = 0;
    for (const c of byRank(pool.filter(c => was.has(c.hotkey)))) {
      if (retained >= targetU || (fixedSeats && chosen.length >= positions)) break;
      chosen.push(c); take(c);
      retained += Math.min(capacity(c), was.get(c.hotkey)!);
    }
    // Track actual replacements only. A vacancy filler has no previous claim.
    const inherited = new Map<V2Candidate, number>();
    const displaced = new Set<string>();
    for (const challenger of byRank(pool.filter(c => !was.has(c.hotkey) && opts.ready?.has(groupKey(t.model, t.tier) + '|' + c.hotkey)))) {
      if (fixedSeats ? chosen.length < positions : filled(chosen) < targetU) break; // vacancies are filled below in rank order
      const weakest = byRank(chosen)[chosen.length - 1];
      if (!beats(challenger, weakest)) continue;
      inherited.set(challenger, was.get(weakest.hotkey)!);
      displaced.add(weakest.hotkey);
      chosen[chosen.indexOf(weakest)] = challenger;
      held.set(personOf(weakest), held.get(personOf(weakest))! - 1); take(challenger);
    }
    while (filled(chosen) < targetU && (!fixedSeats || chosen.length < positions)) {
      const next = pool.filter(c => !chosen.includes(c)).sort((a, b) => compareCandidates(a, b, t.slots, held))[0];
      if (!next) break;
      chosen.push(next); take(next);
    }
    // Protect returning credits, then transfer each defeated holder's previous
    // award in challenge order. Only then can anyone expand into spare capacity.
    let remaining = targetU;
    const awards = new Map<V2Candidate, number>();
    for (const c of chosen) {
      // A displaced holder may re-enter as a vacancy filler if a winner is smaller.
      const prior = displaced.has(c.hotkey) ? 0 : was.get(c.hotkey) ?? 0;
      const u = Math.min(remaining, capacity(c), prior);
      awards.set(c, u);
      remaining -= u;
    }
    for (const [winner, previousUnits] of inherited) {
      const u = Math.min(remaining, capacity(winner), previousUnits);
      awards.set(winner, u);
      remaining -= u;
    }
    for (const c of chosen) {
      const u = awards.get(c)!;
      const extra = Math.min(remaining, capacity(c) - u);
      awards.set(c, u + extra);
      remaining -= extra;
    }
    let rank = 0, at = 0;
    for (const c of byRank(chosen)) {
      const u = awards.get(c)!;
      if (!(u > 0)) continue;
      members.push({hotkey: c.hotkey, owner: c.owner, person: personOf(c), model: t.model, tier: t.tier, role: (fixedSeats ? rank < t.primary : at < primaryU) ? 'primary' : 'reserve',
        rank: ++rank, slots: slotsFor(t, u), units: u, proven: c.provenSlots, ceiling: c.ceilingUnits, gpus: c.gpus, incumbent: was.has(c.hotkey)});
      at += u;
      usedKeys.add(c.hotkey); c.gpus.forEach(g => usedGpus.add(g));
    }
  }
  return {policy: V2_POLICY, epoch, preparedAt: new Date(opts.now ?? Date.now()).toISOString(), targets: [...targets],
    totalUnits: targetUnits(targets), filledUnits: members.reduce((n, m) => n + m.units, 0), members};
}

/** Challengers currently strictly ahead of the weakest valid incumbent of their model and tier. */
export function beatingNow(previous: V2Roster | undefined, candidates: readonly V2Candidate[], barMs?: number, vacancy?: Set<string>, prior?: V2Roster) {
  const out = new Set<string>();
  if (!previous) return out;
  const valid = candidates.filter(c => !qualification(c, barMs));
  for (const t of previous.targets) {
    const was = new Set(previous.members.filter(m => m.model === t.model && m.tier === t.tier).map(m => m.hotkey));
    const incumbents = candidates.filter(c => c.model === t.model && was.has(c.hotkey) && eligibleFor(c,t.tier) && !qualification(c,barMs,retainsLowDemandSeat(c,t,previous,prior))).sort((a, b) => compareCandidates(a, b, t.slots));
    const vacant = introductory(t) ? incumbents.length < t.primary + t.reserve : incumbents.reduce((n, c) => n + Math.min(unitsOf(c), memberCap(t)), 0) < (t.primary + t.reserve) * t.gpuUnits;
    const weakest = incumbents[incumbents.length - 1];
    // Open is a fallback for verified operators. A same-model upgrade still
    // needs a full challenge. ZDR is allocated first and consumes the hotkey.
    const assigned = new Set(previous.members.filter(m =>
      !(t.tier === 'zdr' && m.tier === 'open' && m.model === t.model)).map(m => m.hotkey));
    for (const c of valid) if (c.model === t.model && eligibleFor(c, t.tier) && !assigned.has(c.hotkey)) {
      const key = groupKey(t.model, t.tier) + '|' + c.hotkey;
      if (vacant) vacancy?.add(key);
      else if (weakest && beats(c, weakest)) out.add(key);
    }
  }
  return out;
}

/** Only existing qualified challengers can pause. Resume by shifting the effective
 * start forward by the full gap, including any restart during the pause. */
export function advanceChallenges(stored: ReadonlyMap<string, number>, pausedAt: ReadonlyMap<string, number>,
  beating: ReadonlySet<string>, vacancy: ReadonlySet<string>, now: number) {
  const clocks = updateChallenges(stored, beating, now);
  const pauses = new Map<string, number>();
  for (const [key, since] of stored) {
    const paused = pausedAt.get(key);
    const gap = paused === undefined ? 0 : Math.max(0, now - paused);
    if (beating.has(key)) {
      clocks.set(key, gap >= V2.vacancyPauseMs ? now : since + gap);
    } else if (vacancy.has(key) && gap < V2.vacancyPauseMs) {
      pauses.set(key, paused ?? now);
      clocks.set(key, since);
    }
  }
  const ready = readyChallenges(clocks, now);
  for (const key of pauses.keys()) ready.delete(key);
  return {clocks, pauses, ready};
}

/** Keeps the first time each challenge was seen while it continues; drops any that lapsed. */
export function updateChallenges(previous: ReadonlyMap<string, number>, beating: ReadonlySet<string>, now: number) {
  return new Map([...beating].map(k => [k, previous.get(k) ?? now] as [string, number]));
}
export const readyChallenges = (since: ReadonlyMap<string, number>, now: number) =>
  new Set([...since].filter(([, at]) => now - at >= V2.challengeMs).map(([k]) => k));

export function validateV2(plan: V2Roster) {
  if (plan.policy !== V2_POLICY || !Number.isSafeInteger(plan.epoch) || plan.epoch <= 0 || !Array.isArray(plan.targets)) throw Error('invalid_paid_roster');
  if (plan.totalUnits !== targetUnits(plan.targets)) throw Error('invalid_paid_roster');
  const keys = new Set<string>(), gpus = new Set<string>();
  let filled = 0;
  const groupSizes = new Map<string, number>();
  for (const m of plan.members) {
    const key = groupKey(m.model,m.tier);
    groupSizes.set(key,(groupSizes.get(key) ?? 0) + 1);
  }
  for (const m of plan.members) {
    const t = plan.targets.find(t => t.model === m.model && t.tier === m.tier);
    if (!t || !m.hotkey || !m.owner || !['primary', 'reserve'].includes(m.role) || !m.gpus.length || new Set(m.gpus).size !== m.gpus.length ||
      keys.has(m.hotkey) || m.gpus.some(g => !g || gpus.has(g)) || !(m.units > 0) || m.units !== step8(m.units) ||
      m.units > Math.min(unitsFor(m.model, m.proven, m.ceiling), t.tier === 'zdr' && m.role === 'primary' && groupSizes.get(groupKey(m.model,m.tier)) === 1
        ? (t.primary + t.reserve) * t.gpuUnits : memberCap(t)) || m.slots !== slotsFor(t, m.units)) throw Error('invalid_paid_roster_member');
    keys.add(m.hotkey); m.gpus.forEach(g => gpus.add(g)); filled += m.units;
  }
  for (const t of plan.targets) {
    const group = plan.members.filter(m => m.model === t.model && m.tier === t.tier);
    if (t.model === DS1214 && (t.tier !== 'open' || t.slots !== DS_LAUNCH.slots || t.gpuUnits !== DS_LAUNCH.gpuUnits))
      throw Error('invalid_deepseek_target');
    if (t.launchStartedAt !== undefined && (!introductory(t) || !inLaunch(t.launchStartedAt, Date.parse(plan.preparedAt)) ||
        t.primary !== DS_LAUNCH.primary || t.reserve !== DS_LAUNCH.reserve || group.length > t.primary + t.reserve ||
        group.some((m,i) => m.role !== (i < t.primary ? 'primary' : 'reserve'))))
      throw Error('invalid_deepseek_launch');
    if (group.reduce((n, m) => n + m.units, 0) > (t.primary + t.reserve) * t.gpuUnits) throw Error('roster_over_target');
  }
  if (filled > plan.totalUnits || filled !== plan.filledUnits) throw Error('roster_over_budget');
  return plan;
}

/** Capacity score per member: credited units x epoch uptime, in millionths of a unit. Gated or re-owned hotkeys score 0. */
export function rosterScoresV2(plan: V2Roster, stats: Record<string, {uptime: number; gated: boolean}>, owners: ReadonlyMap<string, string>,
  proven?: ReadonlyMap<string, {units: number}>) {
  validateV2(plan);
  const scores = new Map<string, number>();
  for (const m of plan.members) {
    const s = stats[m.hotkey];
    // A later load test (an unannounced re-test) can lower the credited units for the epoch, never raise them.
    const units = proven ? Math.min(m.units, proven.get(`${m.hotkey}|${m.model}`)?.units ?? 0) : m.units;
    if (s && !s.gated && owners.get(m.hotkey) === m.owner && s.uptime > 0 && s.uptime <= 1 && units > 0) scores.set(m.hotkey, Math.floor(units * 1e6 * s.uptime));
  }
  return {scores, scale: plan.totalUnits * 1e6};
}

export const publicRosterV2 = (plan: V2Roster) => ({...plan, members: plan.members.map(({gpus, owner, person, ...m}) => m)});

// ---------- Vesting ----------

export const outage = (s: {uptime: number; gated: boolean} | undefined) => !s || s.gated || !(s.uptime >= V2.outageUptime);
/**
 * Consecutive outage-free epochs ending at (and including) the current one. `history` is newest first:
 * the signed stats of earlier epochs, `null` where no epoch was signed (a gateway gap is not the miner's outage).
 */
export function cleanStreak(hotkey: string, current: Record<string, {uptime: number; gated: boolean}>, history: readonly (Record<string, {uptime: number; gated: boolean}> | null)[]) {
  if (outage(current[hotkey])) return 0;
  let n = 1;
  for (const stats of history) {
    if (stats && outage(stats[hotkey])) break;
    n++;
  }
  return n;
}

// ---------- Allocation ----------

export type V2Input = {hotkey: string; cash: bigint; debit: bigint};
export type V2Account = {hotkey: string; gross: bigint; credit: bigint; vested: bigint; released: bigint; leftover: bigint; base: bigint; usage: bigint;
  recovered: bigint; debt: bigint; pending: bigint; launchPending: bigint; forfeited: bigint};

/** Largest-remainder split of `amount` by positive integer scores, hotkey order on exact ties. */
export function splitByScore(amount: bigint, scores: ReadonlyMap<string, number | bigint>) {
  const entries = [...scores].filter(([, s]) => BigInt(s) > 0n).map(([hotkey, s]) => ({hotkey, score: BigInt(s), award: 0n, remainder: 0n}));
  const out = new Map<string, bigint>();
  if (!entries.length || amount <= 0n) return out;
  const total = entries.reduce((n, e) => n + e.score, 0n);
  let left = amount;
  for (const e of entries) { e.award = amount * e.score / total; e.remainder = amount * e.score % total; left -= e.award; }
  entries.sort((a, b) => a.remainder !== b.remainder ? (a.remainder > b.remainder ? -1 : 1) : a.hotkey < b.hotkey ? -1 : a.hotkey > b.hotkey ? 1 : 0);
  for (let i = 0; i < Number(left); i++) entries[i].award++;
  for (const e of entries) out.set(e.hotkey, e.award);
  return out;
}

// Use the earning epoch even when settlement is delayed or a roster carries forward.
export const ROLLOVER_BURN_FROM = 416198;
export function rolloverBudget(epoch: number, leftover: bigint) {
  if (!Number.isSafeInteger(epoch) || epoch < 0 || leftover < 0n) throw Error('Invalid rollover budget');
  const policyBurn = epoch >= ROLLOVER_BURN_FROM ? leftover / 2n : 0n;
  return {policyBurn, distributable: leftover - policyBurn};
}

/** One cap per eligible roster member. The roster validates unique hotkeys and
 * distinct hardware. Multiple units behind one position share a single cap.
 * Freeze saturated positions before redistributing the excess by capacity.
 */
export function splitRollover(amount: bigint, scores: ReadonlyMap<string, number>) {
  const cap = amount * V2.rolloverCapPercent / 100n;
  const out = new Map<string, bigint>();
  if (cap <= 0n) return out;
  const remaining = new Map<string, bigint>();
  for (const [h, score] of scores) {
    if (!h || !Number.isSafeInteger(score) || score < 0) throw Error('Invalid rollover position or score');
    if (score > 0) remaining.set(h, BigInt(score));
  }
  let left = amount;
  while (remaining.size && left > 0n) {
    const shares = splitByScore(left, remaining);
    const capped = [...shares].filter(([, value]) => value > cap);
    for (const [hotkey, value] of capped.length ? capped : shares) {
      const award = value > cap ? cap : value;
      if (award) out.set(hotkey, award);
      left -= award;
      remaining.delete(hotkey);
    }
  }
  return out;
}

/**
 * One epoch of v2. Capacity budget = 75% of the pool, traffic budget = the rest.
 *  credit_h  = capacity_budget x score_h / (total_target_units x 1e6), less the version cut
 *  vesting   : paid now if the hotkey has `vestEpochs` outage-free epochs, else added to pending;
 *              an outage forfeits only that hotkey's pending balance
 *  traffic_h = min(70% x customer-capped funded cash_h, pro rata share of the traffic budget), less the version cut
 *  leftover  = pool - paid capacity - traffic - version cut, split over roster members by capacity score
 * Burn = policy burn + version cut + refund recovery + rounding + rollover that cannot fit under the cap.
 */
export function allocateV2(a: {
  protection?: string[];
  vacancies?: readonly V2Member[];
  epoch: number;
  vacancyScale?: number; pool: bigint; owner: string; scale: number; scores: ReadonlyMap<string, number>; inputs: readonly V2Input[];
  samples?: ReadonlyMap<string, VersionCounts>; identity?: ReadonlyMap<string, {eligible: number; total: number}>;
  launch?: {members: ReadonlySet<string>; pending: ReadonlyMap<string,bigint>; vestEpochs:number};
  pending?: ReadonlyMap<string, bigint>; streak: (hotkey: string) => number; vestEpochs: number;
}) {
  const {pool, owner} = a;
  if (pool <= 0n || pool > BigInt(Number.MAX_SAFE_INTEGER) || !owner) throw Error('Invalid miner pool or burn destination');
  if (!Number.isSafeInteger(a.scale) || a.scale <= 0) throw Error('Invalid capacity denominator');
  let scoreTotal = 0;
  for (const [k, s] of a.scores) { if (k === owner || !Number.isSafeInteger(s) || s < 0) throw Error('Invalid verified capacity score'); scoreTotal += s; }
  if (scoreTotal > a.scale) throw Error('Invalid capacity denominator');
  const capacityBudget = pool * V2.capacityPercent / 100n, trafficBudget = pool - capacityBudget;
  const accounts = new Map<string, V2Account>();
  const acct = (hotkey: string) => {
    let x = accounts.get(hotkey);
    if (!x) accounts.set(hotkey, x = {hotkey, gross: 0n, credit: 0n, vested: 0n, released: 0n, leftover: 0n, base: 0n, usage: 0n, recovered: 0n, debt: 0n, pending: a.pending?.get(hotkey) ?? 0n, launchPending: a.launch?.pending.get(hotkey) ?? 0n, forfeited: 0n});
    return x;
  };
  const seen = new Set<string>();
  for (const i of a.inputs) {
    if (!i.hotkey || seen.has(i.hotkey) || i.cash < 0n || i.debit < 0n) throw Error('Invalid reward inputs');
    seen.add(i.hotkey);
    const x = acct(i.hotkey); x.gross = i.hotkey === owner ? 0n : i.cash; x.debt = i.debit;
  }
  for (const [k, p] of a.pending ?? []) if (p < 0n || k === owner) throw Error('Invalid pending capacity'); else acct(k);
  if (a.launch && (!Number.isSafeInteger(a.launch.vestEpochs) || a.launch.vestEpochs <= 0 || a.launch.vestEpochs > a.vestEpochs))
    throw Error('Invalid launch vesting period');
  for (const [key, amount] of a.launch?.pending ?? [])
    if (amount < 0n || amount > (a.pending?.get(key) ?? 0n)) throw Error('Invalid launch balance');
  const required = (h:string) => a.launch?.members.has(h) ? a.launch.vestEpochs : a.vestEpochs;
  const versionCut = (amount: bigint, hotkey: string) => {
    const c = a.samples?.get(hotkey);
    return c?.outdated ? amount * BigInt(c.outdated) * BigInt(c.rolloutCut??50) / (100n * BigInt(c.outdated + c.current + c.unknown)) : 0n;
  };
  let withheld = 0n, identityCut = 0n;
  // 1. Capacity credit for this epoch.
  for (const [hotkey, score] of a.scores) {
    const x = acct(hotkey);
    let credit = capacityBudget * BigInt(score) / BigInt(a.scale);
    // Only ZDR-tier members are passed here: their credit needs explicit identity evidence on every sample.
    const id = a.identity?.get(hotkey);
    if (id) {
      const kept = id.total > 0 ? credit * BigInt(Math.min(id.eligible, id.total)) / BigInt(id.total) : 0n;
      identityCut += credit - kept; credit = kept;
    }
    const cut = versionCut(credit, hotkey);
    withheld += cut; x.credit = credit - cut;
  }
  // 2. Vesting. Releases of older pending credit are bounded by the unspent capacity budget.
  const releases = new Map<string, bigint>();
  let spent = withheld;
  for (const x of accounts.values()) {
    if (x.hotkey === owner) continue;
    const streak = a.streak(x.hotkey);
    const accelerated = a.launch?.members.has(x.hotkey);
    if (streak === 0) {
      x.forfeited = x.pending; x.pending = x.credit; x.launchPending = accelerated ? x.credit : 0n;
      continue;
    }
    // Only credits earned in launch seats can vest early. Never unlock a
    // previous model's balance by switching a hotkey to DeepSeek.
    const due = streak >= a.vestEpochs ? x.pending :
      a.launch && streak >= a.launch.vestEpochs ? x.launchPending : 0n;
    if (due > 0n) releases.set(x.hotkey, due);
    if (streak < required(x.hotkey)) {
      x.pending += x.credit;
      if (accelerated) x.launchPending += x.credit;
    } else { x.vested = x.credit; spent += x.credit; }
  }
  const wanted = [...releases.values()].reduce((n, v) => n + v, 0n), room = capacityBudget > spent ? capacityBudget - spent : 0n;
  const released = wanted <= room ? releases : splitByScore(room, releases);
  for (const [hotkey, amount] of released) { const x = acct(hotkey); const r = amount > x.pending ? x.pending : amount; x.released = r; x.pending -= r; x.launchPending -= r < x.launchPending ? r : x.launchPending; }
  const releasedTotal = [...accounts.values()].reduce((n,x)=>n+x.released,0n);
  // 3. Traffic: 70% of capped funded cash, scaled down to the traffic budget, never up.
  const due = new Map<string, bigint>();
  let dueTotal = 0n;
  for (const x of accounts.values()) { const d = x.gross * V2.cashMultiplierTenths / 10n; due.set(x.hotkey, d); dueTotal += d; }
  for (const x of accounts.values()) {
    let usage = dueTotal > trafficBudget ? due.get(x.hotkey)! * trafficBudget / dueTotal : due.get(x.hotkey)!;
    const cut = versionCut(usage, x.hotkey);
    withheld += cut; x.usage = usage - cut;
  }
  // 4. Leftover to roster capacity: vested, current-version members first; all scored members if none is vested.
  let allocated = withheld;
  for (const x of accounts.values()) allocated += x.vested + x.released + x.usage;
  // Only empty published units qualify. Never burn the same money as a release
  // or a version penalty, or take a vacancy out of the traffic budget.
  const empty = a.vacancyScale ?? 0;
  if (!Number.isSafeInteger(empty) || empty < 0 || empty + scoreTotal > a.scale) throw Error('Invalid vacant capacity');
  const vacant = capacityBudget * BigInt(empty) / BigInt(a.scale);
  const vacancyBurn = vacant < room-releasedTotal ? vacant : room-releasedTotal;
  const leftover = pool - allocated - vacancyBurn;
  if (leftover<0n) throw Error('v2_overallocated');
  const current = (h: string) => { const c = a.samples?.get(h); return !c || !c.outdated || !!c.rolloutCut; };
  const pick = (vestedOnly: boolean) => new Map([...a.scores].filter(([h, s]) => s > 0 && current(h) && (!vestedOnly || a.streak(h) >= required(h))));
  let recipients = pick(true);
  if (!recipients.size) recipients = pick(false);
  const {policyBurn, distributable} = rolloverBudget(a.epoch, leftover);
  const paidByKey=new Map<string,bigint>();
  const awards = splitRollover(distributable, recipients);
  for (const [hotkey, amount] of awards) acct(hotkey).leftover = amount;
  // 5. Refund recovery comes off each hotkey's total and burns.
  let burned = pool;
  const weights: {hotkey: string; weight: number}[] = [];
  for (const x of accounts.values()) {
    const cut = versionCut(x.leftover,x.hotkey);
    x.leftover -= cut;
    withheld += cut;
    x.base = x.vested + x.released + x.leftover;
    const total = x.base + x.usage;
    x.recovered = x.debt < total ? x.debt : total;
    x.debt -= x.recovered;
    const paid = total - x.recovered;
    if (paid > 0n) weights.push({hotkey: x.hotkey, weight: Number(paid) / Number(pool)});
    paidByKey.set(x.hotkey,paid);
    burned -= paid;
  }
  // Pay only from the policy burn, after normal allocations and debt recovery.
  const eligible=(a.protection??[]).filter(h=>h!==owner && !a.scores.has(h) &&
    !accounts.get(h)?.recovered && !accounts.get(h)?.debt && a.streak(h)>=a.vestEpochs);
  const awardsByKey=protectionAwards(pool,policyBurn,eligible,paidByKey);
  // Freeze all normal awards first. Even a large vesting release can only
  // reduce the residual vacancy burn, never another miner's payment.
  const vacancyAwards:{hotkey:string; model:string; tier:Tier; units:number; micro_usd:number}[]=[];
  let filledAmount=0n, filledScale=0;
  const addPayment=(h:string,amount:bigint)=>{
    const x=acct(h);
    x.base+=amount;
    const existing=weights.find(w=>w.hotkey===h);
    const weight=Number((paidByKey.get(h)??0n)+amount)/Number(pool);
    if(existing) existing.weight=weight;
    else weights.push({hotkey:h,weight});
  };
  for(const {hotkey:h,units,model,tier} of a.vacancies??[]) {
    const score=units*1e6;
    if(!Number.isSafeInteger(score) || score<=0 || filledScale+score>empty || h===owner ||
      a.scores.has(h) || accounts.get(h)?.recovered || accounts.get(h)?.debt ||
      vacancyAwards.some(x=>x.hotkey===h) || !(a.streak(h)>=a.vestEpochs)) continue;
    const amount=vacancyBurn*BigInt(score)/BigInt(empty);
    // Never stack an incoming seat floor with the temporary capacity award.
    if(amount<=(awardsByKey.get(h)??0n)) continue;
    awardsByKey.delete(h);
    addPayment(h,amount);
    acct(h).credit+=amount;
    acct(h).vested+=amount;
    filledAmount+=amount;
    filledScale+=score;
    vacancyAwards.push({hotkey:h,model,tier,units,micro_usd:Number(amount)});
  }
  let protectedAmount=0n;
  for(const [h,amount] of awardsByKey) {
    addPayment(h,amount);
    protectedAmount+=amount;
  }
  burned-=protectedAmount+filledAmount;
  if (burned < 0n || protectedAmount>policyBurn || filledAmount>vacancyBurn) throw Error('v2_overallocated');
  if (burned) weights.push({hotkey: owner, weight: Number(burned) / Number(pool)});
  weights.sort((p, q) => p.hotkey.localeCompare(q.hotkey));
  const list = [...accounts.values()].sort((p, q) => p.hotkey.localeCompare(q.hotkey));
  const sum = (f: (x: V2Account) => bigint) => list.reduce((n, x) => n + f(x), 0n);
  const distributed = sum(x => x.leftover);
  return {weights, accounts: list, burned, withheld, identityCut, leftover: distributed, leftoverRecipients: awards.size,
    policyBurn:policyBurn-protectedAmount, protectedAmount, protectedKeys:[...awardsByKey.keys()],
    vacancyAwards, filledAmount, vacancyBurn:vacancyBurn-filledAmount, unallocatedRollover: distributable - [...awards.values()].reduce((n,v)=>n+v,0n),
    credit: sum(x => x.credit), vested: sum(x => x.vested), released: sum(x => x.released), pending: sum(x => x.pending),
    forfeited: sum(x => x.forfeited), usage: sum(x => x.usage), recovered: sum(x => x.recovered)};
}

// Microdollars rounded down. Never borrow from other burns or regular payments.
// Equal maximum per recipient when the budget is tight, irrespective of rank.
export function protectionAwards(pool:bigint, policyBurn:bigint, eligible:string[], paid:Map<string,bigint>) {
  const floor=pool/20000n;
  const budget=policyBurn<pool/2000n?policyBurn:pool/2000n;
  const keys=[...new Set(eligible)].filter(h=>(paid.get(h)??0n)<floor);
  const awards=new Map<string,bigint>();
  if(!keys.length || budget<=0n) return awards;
  const limit=budget/BigInt(keys.length);
  for(const h of keys) {
    const gap=floor-(paid.get(h)??0n);
    if(limit>0n) awards.set(h,gap<limit?gap:limit);
  }
  return awards;
}
