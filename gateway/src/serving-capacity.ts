import { randomBytes, randomInt } from 'node:crypto';
import type { Hub } from './hub';
import {
  agreement,
  chunkPositions,
  DEFAULT_THRESHOLDS,
  minerRequest,
  positionsFromChunks,
  seededThresholds,
  type Position,
  type Thresholds,
} from './verify';
import type { RewardWindowRow } from './reward-transition';

type Replay = { body: Record<string, unknown>; positions: Position[] };
type Timing = { tokens: number; firstMs: number; decodeMs: number; replay: Replay };
type Tokenizer = { count(text: string): number };
type Wave = { budget: number; rates: Record<string, number> };
export type ServingWindow = {
  observedSlot: number;
  model: string;
  complete: boolean;
  checked: boolean;
  waves: Wave[];
};
type Reference = (body: Record<string, unknown>) => Promise<unknown[]>;

async function probe(
  hub: Hub,
  model: string,
  key: string,
  tk: Tokenizer,
  signal: AbortSignal,
): Promise<Timing | null> {
  const random = randomBytes(12).toString('hex');
  const body = minerRequest(
    {
      model,
      temperature: 0,
      messages: [
        {
          role: 'user',
          content:
            'Write a short fictional mission log for spacecraft ' +
            random +
            '. Describe its discovery and the next maneuver.',
        },
      ],
    },
    48,
  );
  const start = performance.now();
  const positions: Position[] = [];
  let text = '',
    first = -1,
    last = -1,
    firstChunk = '',
    stopped = false;
  for await (const frame of hub.serveCapacityProbe(key, body, signal)) {
    if (positions.length < 12) positions.push(...chunkPositions(frame).slice(0, 12 - positions.length));
    const c = (
      frame as {
        choices?: {
          delta?: { content?: string; reasoning_content?: string; reasoning?: string };
          finish_reason?: string;
        }[];
      }
    ).choices?.[0];
    const d = c?.delta;
    const piece = [d?.reasoning_content ?? d?.reasoning, d?.content]
      .filter((p) => typeof p === 'string')
      .join('');
    if (piece) {
      last = performance.now() - start;
      if (first < 0) {
        first = last;
        firstChunk = piece;
      }
      text += piece;
      if (text.length > 4096) return null;
    }
    if (c?.finish_reason === 'stop' || c?.finish_reason === 'length') stopped = true;
  }
  const count = tk.count(text);
  const decoded = count - tk.count(firstChunk);
  return stopped && count >= 12 && count <= 48 && decoded > 0 && last > first && positions.length >= 8
    ? { tokens: count, firstMs: first, decodeMs: (last - first) / decoded, replay: { body, positions } }
    : null;
}

// Every topology faces the same ladder. No key mints a lane and no owner's
// reported GPU count, address or declared slot count sets the size of a wave.
const LOADS = [4, 8, 16, 32, 64];
const WINDOW_MS = 5000;
const MAX_PER_ROUTE = 16;
export function qualifiedRates(w: ServingWindow) {
  if (w.complete !== true || w.checked !== true || !Array.isArray(w.waves) || w.waves.length < 2) return;
  const a = w.waves[w.waves.length - 2],
    b = w.waves[w.waves.length - 1];
  if (
    !a ||
    !b ||
    !LOADS.includes(a.budget) ||
    !LOADS.includes(b.budget) ||
    b.budget !== 2 * a.budget ||
    !a.rates ||
    !b.rates
  )
    return;
  const keys = Object.keys(a.rates);
  if (!keys.length || keys.length > a.budget || keys.length !== Object.keys(b.rates).length) return;
  const rates = new Map<string, number>();
  for (const k of keys) {
    const low = a.rates[k],
      high = b.rates[k];
    if (
      !Number.isFinite(low) ||
      !Number.isFinite(high) ||
      low <= 0 ||
      high <= 0 ||
      low > (a.budget * 8 * 48 * 1000) / WINDOW_MS ||
      high > (b.budget * 8 * 48 * 1000) / WINDOW_MS ||
      Math.min(low, high) < 0.9 * Math.max(low, high)
    )
      return;
    rates.set(k, low); // Use one common wave for the entire roster.
  }
  return rates;
}

export async function sampleServing(
  hub: Hub,
  tokenizers: ReadonlyMap<string, Tokenizer>,
  slot: number,
  stopping: () => boolean,
  reference?: Reference,
  thresholds?: ReadonlyMap<string, { thresholds: Thresholds }>,
): Promise<ServingWindow | undefined> {
  const roster = hub.miners().filter((s) => s.tier === 'open' && !s.draining);
  const models = [...tokenizers.keys()].sort();
  if (!models.length || stopping()) return;
  const model = models[slot % models.length];
  const all = roster.filter((s) => s.models.includes(model));
  const idle = hub
    .idleCapacitySlots()
    .filter((s) => s.model === model && hub.supportState(s.hotkey)?.supportsServingProbe);
  if (!idle.length) return;
  // Partial cohorts exercise the same path for diagnostics but can never be
  // added together for money or routing. Larger cohorts stay on existing policy.
  for (let i = idle.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [idle[i], idle[j]] = [idle[j], idle[i]];
  }
  const peers = idle.slice(0, 32);
  const keys = peers.map((p) => p.hotkey);
  const complete = keys.length === all.length && all.every((s) => keys.includes(s.hotkey));
  const result: ServingWindow = { observedSlot: slot, model, complete, checked: false, waves: [] };
  const replay = new Map<string, { seen: number; sample: Replay }>();
  const guards = keys.map((k) => hub.capacityObservation(k));
  const unchanged = () =>
    !stopping() &&
    guards.every((g) => g?.uninterrupted()) &&
    (!complete ||
      hub.miners().filter((s) => s.tier === 'open' && !s.draining && s.models.includes(model)).length ===
        all.length);
  // Partial observations need only a small diagnostic sample.
  if (!complete) {
    keys.splice(4);
    peers.splice(4);
    guards.splice(4);
  }
  for (const budget of LOADS) {
    if (budget < keys.length) continue;
    const perKey = keys.map((_, i) => Math.floor(budget / keys.length) + (i < budget % keys.length ? 1 : 0));
    if (!unchanged() || perKey.some((n, i) => n > MAX_PER_ROUTE || n >= (peers[i].slots ?? 0))) break;
    if (!complete && budget > 8) break;
    const ctrl = new AbortController();
    let invalid = false;
    const guard = setInterval(() => {
      if (!unchanged()) {
        invalid = true;
        ctrl.abort();
      }
    }, 75);
    const timer = setTimeout(() => ctrl.abort(), WINDOW_MS);
    const deadline = performance.now() + WINDOW_MS;
    const totals = new Map(keys.map((key) => [key, 0]));
    try {
      let started = 0;
      await Promise.all(
        keys.flatMap((key, i) =>
          Array.from({ length: perKey[i] }, async () => {
            let completed = 0;
            try {
              while (!ctrl.signal.aborted && performance.now() < deadline) {
                // A gateway resource ceiling is missing evidence, never a lower score.
                if (++started > budget * 8) {
                  invalid = true;
                  ctrl.abort();
                  break;
                }
                const r = await probe(hub, model, key, tokenizers.get(model)!, ctrl.signal);
                if (ctrl.signal.aborted || performance.now() > deadline) break;
                if (!r) {
                  invalid = true;
                  ctrl.abort();
                  break;
                }
                completed++;
                const n = (replay.get(key)?.seen ?? 0) + 1;
                replay.set(key, { seen: n, sample: randomInt(n) === 0 ? r.replay : replay.get(key)!.sample });
                if (r.firstMs <= 3000 && r.decodeMs <= 80) totals.set(key, totals.get(key)! + r.tokens);
              }
            } catch {
              if (!ctrl.signal.aborted) {
                invalid = true;
                ctrl.abort();
              }
            }
            if (!completed) invalid = true;
          }),
        ),
      );
    } finally {
      clearTimeout(timer);
      clearInterval(guard);
      ctrl.abort();
    }
    if (invalid || !unchanged()) {
      result.complete = false;
      break;
    }
    result.waves.push({
      budget,
      rates: Object.fromEntries([...totals].map(([k, n]) => [k, (n * 1000) / WINDOW_MS])),
    });
    if (qualifiedRates({ ...result, checked: true })) break;
  }
  // Reservoir-sample a completed synthetic replay per participant after the
  // commitments. The independently operated reference sees no customer content.
  if (qualifiedRates({ ...result, checked: true }) && replay.size === keys.length) {
    // A separate, admitted confidential session can referee open-tier work if
    // no Kitani-owned reference endpoint is configured. Never referee itself.
    const referee =
      reference ??
      (async (body: Record<string, unknown>) => {
        const trusted = hub
          .miners()
          .find(
            (s) =>
              s.tier === 'private' &&
              !s.draining &&
              hub.teeVerified(s.hotkey) &&
              s.models.includes(model) &&
              s.slots[model].max - s.slots[model].active >= 2,
          );
        if (!trusted) return [];
        const chunks: unknown[] = [];
        let seen = 0;
        for await (const chunk of hub.serve(trusted.hotkey, body, AbortSignal.timeout(5000))) {
          chunks.push(chunk);
          seen += chunkPositions(chunk).length;
          if (seen >= 12) break;
        }
        return chunks;
      });
    const list = [...replay.values()];
    const bounds = seededThresholds(thresholds?.get(model)?.thresholds ?? DEFAULT_THRESHOLDS);
    for (let i = 0; i < list.length; i += 4) {
      const verified = await Promise.all(
        list.slice(i, i + 4).map(async ({ sample }) => {
          const trusted = positionsFromChunks(await referee({ ...sample.body, max_tokens: 12 }));
          const match = agreement(trusted, sample.positions, bounds);
          return match.pass && match.compared >= 8;
        }),
      );
      if (!verified.every(Boolean)) return result;
    }
    result.checked = true;
  }
  return result;
}

export function serviceProfiles(rows: readonly RewardWindowRow[], earningEpoch: number) {
  const slots = new Map<number, RewardWindowRow | null>();
  for (const row of rows) {
    const slot = Number(row.slot);
    if (Number.isSafeInteger(slot) && slot >= (earningEpoch - 4) * 4 && slot < earningEpoch * 4)
      slots.set(slot, slots.has(slot) ? null : row);
  }
  const models = new Map<
    string,
    { roster: string; rounds: number; sum: Map<string, number>; last: number }
  >();
  for (const [slot, row] of [...slots].sort(([a], [b]) => a - b)) {
    const w = (row?.rates as { serving_v1?: ServingWindow } | null)?.serving_v1;
    if (!w || w.observedSlot !== slot - 1 || typeof w.model !== 'string') continue;
    const rates = qualifiedRates(w);
    if (!rates) {
      models.delete(w.model);
      continue;
    }
    const roster = JSON.stringify([...rates.keys()].sort());
    let group = models.get(w.model);
    if (!group || group.roster !== roster) {
      group = { roster, rounds: 0, sum: new Map(), last: w.observedSlot };
      models.set(w.model, group);
    }
    group.rounds++;
    group.last = w.observedSlot;
    for (const [k, n] of rates) group.sum.set(k, (group.sum.get(k) ?? 0) + n);
  }
  const perModel = new Map<string, Map<string, number>>();
  const combined = new Map<string, number>();
  let rounds = 0;
  for (const [model, g] of models) {
    if (g.rounds < 2 || g.last < (earningEpoch - 2) * 4) continue;
    perModel.set(model, new Map([...g.sum].map(([k, v]) => [k, v / g.rounds])));
    // Each slot tests only one model. All keys have the same time denominator.
    // Advertising another model never adds a second simultaneous observation.
    const total = [...g.sum.values()].reduce((sum, n) => sum + n, 0);
    for (const [k, v] of g.sum) combined.set(k, (combined.get(k) ?? 0) + (g.rounds * v) / total);
    rounds += g.rounds;
  }
  if (rounds) for (const [k, n] of combined) combined.set(k, n / rounds);
  return { perModel, combined, rounds };
}
