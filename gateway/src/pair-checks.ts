import { randomInt } from 'node:crypto';

import type { compareCapacity } from './capacity-canary';

type Match = 'same_address_and_owner' | 'same_address' | 'same_owner';
export interface PairCandidate { model: string; keys: [string, string]; match?: Match }
type Slot = {peer: string; owner?: string; model: string; hotkey: string};
export type RoundEvidence = Awaited<ReturnType<typeof compareCapacity>> & {
  observed_at: string;
  match?: Match;
  endpoints: {hotkey: string; owner: string | null; reported_gpu: string | null}[];
};
export const reviewCriteria = {
  consecutive_rounds: 3,
  min_spacing_minutes: 30,
  aggregate_retained_below: 0.70,
  each_endpoint_retained_below: 0.80,
  max_solo_fastest_to_slowest: 1.25,
};
type SampledPair = PairCandidate & {eligibleRoutes: number};
type Selection = (PairCandidate & {mode: 'automatic_pair'; reason: 'capacity_check_queued'})
  | (SampledPair & {mode: 'sampled_inference_pair'; reason: 'uniform_idle_routes' | 'no_due_nomination'});

/** Sample two different model routes with equal probability, irrespective of owner, address or client version. */
export function sampleInferencePair(model: string, keys: string[], draw = (n: number) => randomInt(n)): SampledPair | undefined {
  const routes = [...new Set(keys)];
  if (routes.length < 2) return;
  const first = draw(routes.length), second = draw(routes.length - 1);
  return { model, keys: [routes[first], routes[second < first ? second : second + 1]], eligibleRoutes: routes.length };
}

// Pool only distinct hotkeys serving the same verified model. Addresses stay inside the gateway.
export function candidatePairs(slots: Slot[], day = Math.floor(Date.now() / 86_400_000)): PairCandidate[] {
  const groups = new Map<string, Map<string, Slot>>();
  for (const slot of slots) {
    for (const [kind, value] of [['address', slot.peer], ['owner', slot.owner]]) {
      if (!value || value === 'unknown') continue;
      const id = JSON.stringify([slot.model, kind, value]);
      const group = groups.get(id) ?? new Map<string, Slot>();
      group.set(slot.hotkey, slot);
      groups.set(id, group);
    }
  }

  const pairs = new Map<string, PairCandidate>();
  for (const group of groups.values()) {
    const members = [...group.values()].sort((a, b) => a.hotkey.localeCompare(b.hotkey));
    for (const [index, a] of members.entries()) {
      // Rotate neighbours daily on large shared networks to bound candidate generation.
      const neighbours = members.length <= 8 ? members.slice(index + 1) :
        [members[(index + 1 + day % (members.length - 1)) % members.length]];
      for (const b of neighbours) {
        const sameAddress = !!a.peer && a.peer !== 'unknown' && a.peer === b.peer;
        const sameOwner = !!a.owner && a.owner !== 'unknown' && a.owner === b.owner;
        const keys: [string, string] = a.hotkey < b.hotkey ? [a.hotkey, b.hotkey] : [b.hotkey, a.hotkey];
        const match = sameAddress ? (sameOwner ? 'same_address_and_owner' : 'same_address') : 'same_owner';
        pairs.set(JSON.stringify([a.model, ...keys]), {model: a.model, keys, match});
      }
    }
  }
  return [...pairs.values()];
}

interface PairHistory { at: number; rounds: RoundEvidence[]; reported: boolean }

export class PairChecks {
  private history = new Map<string, PairHistory>();
  private sampleNext = false;
  constructor(private now = Date.now) {}
  private id(p: PairCandidate) { return JSON.stringify([p.model, ...p.keys, p.match]); }

  select(pairs: PairCandidate[]) {
    const now = this.now();
    for (const [id, h] of this.history) if (now - h.at >= 86_400_000) this.history.delete(id);
    const due = pairs.map(pair => ({pair, id: this.id(pair), h: this.history.get(this.id(pair))}))
      .filter(({h}) => !h || now - h.at >= reviewCriteria.min_spacing_minutes * 60_000);
    const rank = (h?: PairHistory) => h?.rounds.length && !h.reported ? 0 : h ? 2 : 1;
    due.sort((a, b) => rank(a.h) - rank(b.h) || (a.h?.at ?? 0) - (b.h?.at ?? 0) ||
      Number(a.pair.match === 'same_owner') - Number(b.pair.match === 'same_owner') || a.id.localeCompare(b.id));
    const next = due[0];
    if (!next) return;
    this.history.set(next.id, {at: now, rounds: next.h?.rounds ?? [], reported: next.h?.reported ?? false});
    return next.pair;
  }

  /** A sampled observation has no nomination or repeat-evidence history. */
  next(nominations: () => PairCandidate[], sample?: () => SampledPair | undefined): Selection | undefined {
    const samplingFirst = this.sampleNext && !!sample;
    if (samplingFirst) {
      const pair = sample();
      if (pair) { this.sampleNext = false; return { ...pair, mode: 'sampled_inference_pair', reason: 'uniform_idle_routes' }; }
    }
    const nominated = this.select(nominations());
    if (nominated) {
      this.sampleNext = true;
      return { ...nominated, mode: 'automatic_pair', reason: 'capacity_check_queued' };
    }
    if (!samplingFirst) {
      const pair = sample?.();
      if (pair) return { ...pair, mode: 'sampled_inference_pair', reason: 'no_due_nomination' };
    }
  }
  evidence(p: PairCandidate) { return this.history.get(this.id(p))?.rounds.slice() ?? []; }

  record(p: PairCandidate, round: RoundEvidence) {
    const h = this.history.get(this.id(p));
    if (!h) return 'inconclusive';
    const {ratio, retained_rates: retained} = round;
    if (round.status !== 'measured' || ratio === null || !Number.isFinite(ratio) || ratio <= 0 ||
        retained?.length !== 2 || retained.some(r => !Number.isFinite(r) || r <= 0)) {
      h.rounds = [];
      h.reported = false;
      return 'inconclusive';
    }
    if (ratio >= reviewCriteria.aggregate_retained_below || retained.some(r => r >= reviewCriteria.each_endpoint_retained_below)) {
      h.rounds = [];
      h.reported = false;
      return ratio < reviewCriteria.aggregate_retained_below ? 'unconfirmed_pair_contention' : 'measured';
    }

    const previous = h.rounds.at(-1);
    if (previous && (round.streams_per_key !== previous.streams_per_key ||
        JSON.stringify(previous.endpoints) !== JSON.stringify(round.endpoints))) {
      h.rounds = [];
      h.reported = false;
    }
    h.rounds.push(round);
    if (h.rounds.length > reviewCriteria.consecutive_rounds) h.rounds.shift();
    if (h.rounds.length < reviewCriteria.consecutive_rounds) return 'measured';
    for (const key of p.keys) {
      const rates = h.rounds.map(r => r.runs.find(run => run.phase === 'solo' &&
        run.samples[0]?.hotkey === key)?.output_tokens_per_wall_second ?? 0);
      if (rates.some(rate => !Number.isFinite(rate) || rate <= 0) ||
          Math.max(...rates) / Math.min(...rates) > reviewCriteria.max_solo_fastest_to_slowest)
        return 'unstable_solo_baseline';
    }
    return h.reported ? 'already_in_review' : 'capacity_review';
  }

  // A failed durable enqueue leaves the alert eligible for retry on the next qualifying round.
  markReported(p: PairCandidate) {
    const h = this.history.get(this.id(p));
    if (h) h.reported = true;
  }
}
