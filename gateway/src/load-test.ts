import { inLaunch } from './deepseek-launch';
import { DS1214, DS_SPEC } from './deepseek1214';
/**
 * Gateway-run load tests for SN132 v2 capacity (docs/PAID-CAPACITY.md, "Proven concurrency").
 *
 * Credit follows concurrency the gateway itself has proven, never what a miner advertises:
 *   units = min(ceiling(GPU classes), gpuUnits x proven / reference concurrency)
 * The gateway sends N simultaneous synthetic requests, climbing a ladder up to the GPU-class ceiling.
 * A level passes only if every request completes, p95 TTFT is within the v2 bar, the 10th-percentile
 * stream decodes at or above the model's floor, and (for the test as a whole) sampled outputs agree
 * with an independent referee. Proven concurrency is the highest level passed.
 *
 * Synthetic requests are not customer jobs: they create no job, no revenue, and no traffic credit.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { SQL } from 'bun';
import { MODEL_SPECS, V2 } from './emissions-v2';
import { agreement, chunkPositions, DEFAULT_THRESHOLDS, minerRequest, positionsFromChunks, seededThresholds, scoreFingerprint, probeBody, type Fingerprint, type Position } from './verify';

/**
 * Per-GPU unit ceilings by verified (SSH) GPU class. One unit is one reference Qwen position (4 concurrent
 * streams), so a class ceiling of 2 lets a hotkey prove up to 8 concurrent Qwen streams per GPU. The numbers
 * follow decode throughput (memory bandwidth) and KV-cache room relative to an RTX 5090 = 1, rounded down:
 * PRO 6000 has the 5090's bandwidth but 3x the memory (2), H100 ~1.9x bandwidth (2), H200 ~2.7x (3),
 * B200/B300 ~4.5x (4). RTX PRO 5000 Blackwell (48 or 72 GB, ~1.3 TB/s, below the 5090's ~1.8) is 1. They are ceilings only: the load test decides the credited level, and an unknown
 * class has no ceiling (0). Override with KITANI_LOAD_TEST_CEILINGS=class:units,...
 */
export const CLASS_UNITS: Readonly<Record<string, number>> = {
  b300: 4, b200: 4, h200: 3, gh200: 3, h100: 2, rtxpro6000: 2, rtxpro5000: 1, a100: 1, rtx5090: 1,
  rtx6000ada: 1, l40s: 1, a6000: 0.5, rtx4090: 0.5, rtx3090: 0.5, l4: 0.25, a10: 0.25,
};
/** Minimum decode tokens/s of the 10th-percentile stream at a level. Override with KITANI_LOAD_TEST_FLOORS=model:tps,... */
export const DECODE_FLOORS: Readonly<Record<string, number>> = {
  'qwen/qwen4-35b-a3b': 20, 'qwen/qwen4-35b-a3b-uncensored': 20, 'qwen/qwen4-35b-a3b-abliterated': 20,
  [DS1214]: 12, 'qwen/qwen3.8-27b-uncensored': 12, 'z-ai/glm-5.3-flash-uncensored': 12,
};
export const LOAD = {
  /** Each stream asks for this many tokens; at least `minTokens` must arrive. */
  maxTokens: 96, minTokens: 24,
  levelTimeoutMs: 60_000,
  /** Re-test at a random time 12 to 24 hours after the last conclusive test, so at least daily. */
  retestMinMs: 12 * 3_600_000, retestMaxMs: 24 * 3_600_000,
  mismatchRetryMs: 30 * 60_000,
  inconclusiveRetryMs: 30 * 60_000,
  /** A busy miner is skipped; after it has been due this long, the gateway drains it (no new routing, waits for in-flight) to test. */
  drainAfterMs: 6 * 3_600_000, drainWaitMs: 90_000,
  /** Planning uses a test this fresh as is. An older one (up to `maxAgeMs`) counts only up to customer-observed concurrency. */
  freshMs: 72 * 3_600_000, maxAgeMs: 7 * 86_400_000,
  /** At most this many test groups at once, and this many synthetic streams in flight gateway-wide. */
  maxGroups: 2, maxStreams: 128, maxGroupSize: 8,
  /** Highest concurrency ever tested for one hotkey and model. */
  maxLevel: 64,
} as const;

const unitStep = (x: number) => Math.floor(x * 8 + 1e-9) / 8;
const specOf = (model: string) => model === DS1214 ? DS_SPEC : MODEL_SPECS.find(s => s.model === model);

export function parseTable(value: string | undefined, base: Readonly<Record<string, number>>, label: string) {
  const out: Record<string, number> = {...base};
  for (const item of (value ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const at = item.lastIndexOf(':'), key = item.slice(0, at), n = Number(item.slice(at + 1));
    if (at <= 0 || !(Number.isFinite(n) && n >= 0 && n <= 64)) throw Error(`Invalid ${label} entry: ${item}`);
    out[key] = n;
  }
  return out;
}

/** The unit ceiling of a set of SSH-verified GPU classes: the per-class ceilings added together. Unknown classes add 0. */
export function ceilingUnits(classes: readonly (string | null | undefined)[], table: Readonly<Record<string, number>> = CLASS_UNITS) {
  return unitStep(classes.reduce((n, c) => n + (c ? table[c] ?? 0 : 0), 0));
}
/** Concurrency that would earn the ceiling for this model, and no more than LOAD.maxLevel. */
export function ceilingConcurrency(model: string, ceiling: number) {
  const s = specOf(model);
  return s ? Math.min(LOAD.maxLevel, Math.floor(ceiling * s.slots / s.gpuUnits + 1e-9)) : 0;
}
/** Credited units for a proven concurrency: gpuUnits x proven / reference concurrency, at most the ceiling, in 1/8 unit steps. */
export function provenUnits(model: string, proven: number, ceiling: number) {
  const s = specOf(model);
  if (!s || !(proven > 0) || !(ceiling > 0)) return 0;
  return unitStep(Math.min(ceiling, s.gpuUnits * proven / s.slots));
}
/** Ascending concurrency levels to test, ending exactly at min(ceiling concurrency, advertised slots). */
export function ladder(model: string, ceiling: number, advertised: number) {
  const top = Math.min(ceilingConcurrency(model, ceiling), Math.max(0, Math.floor(advertised)));
  if (top < 1) return [];
  const steps = [1, 2, 4, 6, 8, 12, 16, 24, 32, 48, 64].filter(n => n < top);
  return [...steps, top];
}

export type StreamResult = {ok: boolean; ttftMs: number; tokens: number; decodeTps: number; reason?: string};
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))] : NaN;
};
export type LevelResult = {level: number; pass: boolean; reason?: string; completed: number; p95_ttft_ms: number | null; p10_decode_tps: number | null; start_offsets_ms?: number[]; planned_offsets_ms?: number[]};
/** One level: all N streams complete, p95 TTFT within the bar, and the 10th-percentile stream at or above the decode floor. */
export function evaluateLevel(level: number, streams: readonly StreamResult[], barMs: number, floorTps: number): LevelResult {
  const done = streams.filter(s => s.ok);
  const ttft = done.map(s => s.ttftMs), tps = done.map(s => s.decodeTps);
  const base = {level, completed: done.length, p95_ttft_ms: ttft.length ? Math.round(quantile(ttft, .95)) : null,
    p10_decode_tps: tps.length ? Math.round(quantile(tps, .10) * 10) / 10 : null};
  if (streams.length !== level || done.length !== level) return {...base, pass: false, reason: streams.find(s => !s.ok)?.reason ?? 'incomplete'};
  if (!(base.p95_ttft_ms! <= barMs)) return {...base, pass: false, reason: 'ttft_above_bar'};
  if (!(quantile(tps, .10) >= floorTps)) return {...base, pass: false, reason: 'decode_below_floor'};
  return {...base, pass: true};
}

/** Highest passed level below every failure: a failure under the group's combined load (`contended`) lowers an earlier pass. */
export function provenLevel(levels: readonly LevelResult[]) {
  const failed = Math.min(Infinity, ...levels.filter(l => !l.pass).map(l => l.level));
  return Math.max(0, ...levels.filter(l => l.pass && l.level < failed).map(l => l.level));
}

// Bound total launch skew across the entire group, including background streams.
export function launchGap(streams:number, configured:number) {
  return Math.min(configured, Math.floor(400 / Math.max(1, streams - 1)));
}

// ---------- Stored results ----------

export type Proven = {hotkey: string; model: string; proven: number; units: number; ceiling: number; testedAt: number; hardware: string; reason: string | null; legacyMismatch?: boolean};
/** Latest conclusive test per hotkey and model before `at` (and no older than LOAD.maxAgeMs). Settlement and planning both read this. */
export async function provenAt(sql: SQL, at: number): Promise<Map<string, Proven>> {
  const rows = await sql`SELECT DISTINCT ON (hotkey,model) hotkey,model,proven,units::float8 units,ceiling_units::float8 ceiling,tested_at,hardware,reason,
    (reason='output_mismatch' AND (levels->0->>'comparison_version') IS DISTINCT FROM '9') AS legacy_mismatch
    FROM subnet_load_tests WHERE conclusive AND tested_at<${new Date(at)} AND tested_at>=${new Date(at - LOAD.maxAgeMs)}
    ORDER BY hotkey,model,tested_at DESC,id DESC`;
  return new Map(rows.map((r: any) => [`${r.hotkey}|${r.model}`, {hotkey: r.hotkey, model: r.model, proven: Number(r.proven), units: Number(r.units),
    ceiling: Number(r.ceiling), testedAt: new Date(r.tested_at).getTime(), hardware: r.hardware, reason: r.reason, legacyMismatch: r.legacy_mismatch === true}]));
}
export const hardwareKey = (registeredAt: string | number | Date | null | undefined, uuids: readonly string[]) =>
  `${registeredAt ? new Date(registeredAt).toISOString() : '-'}|${[...uuids].sort().join(',')}`;

// ---------- Scheduler ----------

export type LoadTestMiner = {hotkey: string; ip?: string; owner?: string; models: {id: string; max: number; active: number; holding: boolean; verified: boolean}[];
  busy: boolean};
export interface LoadTestHub {
  loadTestView(): LoadTestMiner[];
  holdForCheck(hotkey: string, waitMs: number): Promise<{idle: boolean; release(): void}>;
  serveLoadTest(hotkey: string, body: Record<string, unknown>, signal: AbortSignal, onSend?: (at:number)=>void): AsyncIterable<unknown>;
  capacityObservation(hotkey: string): {uninterrupted(): boolean} | undefined;
}
/** Re-runs a synthetic request elsewhere (Kitani reference, attested miner, or an unrelated peer) and returns its chunks; null when no referee is available. */
export type ReplayBatch = {bodies: readonly Record<string, unknown>[]; offsets: readonly number[]; index: number};
export type AlignedReplay = {positions: Position[]; resumedAfter: number};
export type Referee = (model: string, body: Record<string, unknown>, exclude: ReadonlySet<string>, observed: Position[], candidate: string, batch?: ReplayBatch) => Promise<unknown[] | AlignedReplay | null | 'unconfirmed_peer_mismatch'>;

/** Both negative witnesses must match the candidate's verified GPU configuration. */
export function comparableWitness(candidate: string | null | undefined, first: string | null | undefined, second: string | null | undefined) {
  return !!candidate && candidate === first && candidate === second;
}
// Classify only positions generated from the same preceding context. Full response
// length alone says nothing about how many comparable positions a pair supplied.
function comparisonEvidence(referee: Position[], observed: Position[], resumedAfter?: number) {
  const metrics = agreement(referee, observed, seededThresholds(DEFAULT_THRESHOLDS), -5, resumedAfter);
  const verdict = referee.length < 8 || observed.length < 8 ? 'insufficient_comparison'
    : metrics.compared >= 8 ? (metrics.pass ? 'pass' : 'fail')
    : metrics.pass ? 'compatible_short_prefix'
    : metrics.outside > 0 ? 'early_outside_top5' : 'insufficient_comparison';
  return {metrics, verdict} as const;
}

// A single full greedy match with close top-five membership may be batch drift.
// Only defer a failure. This cannot turn a disputed sample into capacity proof.
function greedyFive(p: Position) {
  return p.top.length === 5 && new Set(p.top.map(t=>t.token)).size === 5 &&
    p.top[0].token === p.token && p.top.every(t=>Number.isFinite(t.logprob) && t.logprob <= p.top[0].logprob && t.logprob <= 0);
}

export function supportsNegativeVerdict(chunks: unknown[], observed: Position[]) {
  const {verdict} = comparisonEvidence(positionsFromChunks(chunks).slice(0, 12), observed);
  return verdict === 'fail' || verdict === 'early_outside_top5';
}

export function supportsPositiveVerdict(chunks: unknown[], observed: Position[]) {
  return comparisonEvidence(positionsFromChunks(chunks).slice(0,12),observed).verdict === 'pass';
}

/** Resume a synthetic Qwen ledger on a proven in-distribution prefix.
 * Only accept affirmative evidence. Unsupported templates and ambiguous tokenization stay inconclusive.
 */
export async function alignLoadReplay(first: unknown[], observed: Position[], batch: ReplayBatch,
  ids: (text:string)=>readonly number[], replay: (batch:ReplayBatch)=>Promise<unknown[] | null>): Promise<AlignedReplay | null> {
  const original = positionsFromChunks(first).slice(0,12);
  const {metrics} = comparisonEvidence(original,observed);
  const offset = metrics.compared;
  if (!offset || offset >= 8 || metrics.outside || original[offset-1].token === observed[offset-1].token) return null;
  const parts = observed.slice(0,offset).map(p=>p.token);
  const prefix = parts.join('');
  if (!/^[\x20-\x7e]{1,96}$/.test(prefix) || prefix !== prefix.trim() || /[<>]/.test(prefix)) return null;
  const expected = parts.flatMap(part=>[...ids(part)]);
  const combined = ids(prefix);
  if (expected.length !== offset || combined.length !== offset || combined.some((id,i)=>id!==expected[i])) return null;
  const body = batch.bodies[batch.index];
  const continued = {...body, messages:[...(body.messages as object[]),{role:'assistant',content:prefix}],
    add_generation_prompt:false,continue_final_message:true};
  const bodies = batch.bodies.map((item,i)=>i===batch.index ? continued : item);
  const next = await replay({...batch,bodies});
  if (!next) return null;
  const positions = [...original.slice(0,offset),...positionsFromChunks(next)].slice(0,12);
  return comparisonEvidence(positions,observed,offset).verdict==='pass' ? {positions,resumedAfter:offset} : null;
}

/** A different GPU class may only supply affirmative evidence. Both full-batch
 * witnesses must pass against the candidate and agree in both directions. */
export async function crossClassReplay(observed: Position[], replay: (index: 0|1) => Promise<unknown[] | null>) {
  const unknown = 'unconfirmed_peer_mismatch' as const;
  const valid = (ps: Position[]) => ps.length >= 8 && ps.every(greedyFive);
  if (!valid(observed.slice(0,12))) return unknown;
  const first = await replay(0);
  if (!first) return unknown;
  const a = positionsFromChunks(first).slice(0,12);
  if (!valid(a) || comparisonEvidence(a,observed).verdict !== 'pass') return unknown;
  const second = await replay(1);
  if (!second) return unknown;
  const b = positionsFromChunks(second).slice(0,12);
  if (!valid(b) || comparisonEvidence(b,observed).verdict !== 'pass' ||
      comparisonEvidence(a,b).verdict !== 'pass' || comparisonEvidence(b,a).verdict !== 'pass') return unknown;
  return first;
}

export function independentPair<T extends {hotkey:string; owner?:string; ip?:string}>(
  peers: T[], identity: (owner:string)=>string): [T,T] | undefined {
  for (const a of peers) {
    if (!a.owner || !a.ip || a.ip==='unknown') continue;
    const person = identity(a.owner);
    const b = peers.find(x=>x.hotkey!==a.hotkey && x.owner && x.owner!==a.owner &&
      identity(x.owner)!==person && x.ip && x.ip!=='unknown' && x.ip!==a.ip);
    if (b) return [a,b];
  }
}

/** Confirm a negative open-peer verdict independently. A split panel supplies no conclusive result. */
export async function corroboratePeer(first: unknown[], observed: Position[], next: () => Promise<unknown[] | null>) {
  const thresholds = seededThresholds(DEFAULT_THRESHOLDS);
  const primary = positionsFromChunks(first).slice(0, 12);
  const a = comparisonEvidence(primary, observed).verdict;
  if (a !== 'fail' && a !== 'early_outside_top5') return first;
  const second = await next();
  if (!second) return 'unconfirmed_peer_mismatch' as const;
  const other = positionsFromChunks(second).slice(0, 12);
  const b = comparisonEvidence(other, observed).verdict;
  if (b !== 'fail' && !(a === 'early_outside_top5' && b === a)) return 'unconfirmed_peer_mismatch' as const;
  // Both referees must reproduce each other's distributions on enough shared context.
  // Two unrelated continuations that each disagree with the candidate prove nothing.
  const forward = agreement(primary, other, thresholds);
  const reverse = agreement(other, primary, thresholds);
  if (forward.compared < 8 || !forward.pass || !reverse.pass) return 'unconfirmed_peer_mismatch' as const;
  return first;
}
export type Hardware = {key: string; classes: (string | null)[]};

type Target = {hotkey: string; model: string; advertised: number; ceiling: number; hardware: string};
export type LaunchPin = {binding: string; fingerprint: Fingerprint; start: number};
export function launchBinding(hotkey: string, hardware: string, fp: Fingerprint) {
  return createHash('sha256').update(JSON.stringify([hotkey, hardware, fp])).digest('hex');
}

type Sample = {body: Record<string, unknown>; positions: Position[]; level: number; batch: ReplayBatch};

const TOPICS = ['a lighthouse keeper', 'a deep-sea survey', 'a mountain rail line', 'an orbital greenhouse', 'a desert observatory',
  'a river delta town', 'a glacier research camp', 'a night market', 'a cargo airship', 'a coral reef census'];
function syntheticBody(model: string, tokenBudget: number = LOAD.maxTokens, staggered = false) {
  const tag = randomBytes(6).toString('hex');
  let content: string;
  if (model === DS1214 || model.startsWith('qwen/')) {
    const start = randomInt(10, 200);
    const deltas = Array.from({length: 16}, () => randomInt(-12, 15));
    content = `An inventory ledger (reference ${tag}) opens with ${start} items. The signed changes in order are ${deltas.join(', ')}. Return a JSON array of the sixteen balances, one integer after each change, in chronological order. Then explain how you checked the final balance. Begin directly with the array.`;
  } else {
    content = `Write a detailed, original short story about ${TOPICS[randomInt(TOPICS.length)]} (reference ${tag}). Use at least 300 words and vivid detail.`;
  }
  if (staggered) content += ' After the requested answer, continue with a detailed step-by-step explanation and several concrete worked examples.';
  return minerRequest({model, temperature: 0, top_p: 1, seed: 0, messages: [{role: 'user', content}]}, tokenBudget);
}

async function runStream(hub: LoadTestHub, hotkey: string, body: Record<string, unknown>, signal: AbortSignal, observe?: (chunk:unknown)=>void, onSend?: (at:number)=>void): Promise<StreamResult & {positions: Position[]; decodeStart?: number; decodeEnd?: number}> {
  let start = performance.now();
  let first = -1, last = -1, tokens = 0, finished = false;
  const positions: Position[] = [];
  try {
    for await (const frame of hub.serveLoadTest(hotkey, body, signal, at=>{start=at;onSend?.(at);})) {
      observe?.(frame);
      const got = chunkPositions(frame);
      const c = (frame as {choices?: {delta?: Record<string, unknown>; finish_reason?: string}[]}).choices?.[0];
      const d = c?.delta;
      const text = [d?.reasoning_content, d?.reasoning, d?.content].some(p => typeof p === 'string' && p.length > 0);
      if (got.length || text) {
        last = performance.now() - start;
        if (first < 0) first = last;
      }
      tokens += got.length;
      if (positions.length < 16) positions.push(...got.slice(0, 16 - positions.length));
      if (c?.finish_reason === 'stop' || c?.finish_reason === 'length') finished = true;
    }
  } catch (e) {
    return {ok: false, ttftMs: Infinity, tokens, decodeTps: 0, positions, reason: signal.aborted ? 'aborted' : 'stream_error'};
  }
  if (!finished) return {ok: false, ttftMs: Infinity, tokens, decodeTps: 0, positions, reason: 'unfinished'};
  if (tokens < LOAD.minTokens || !(last > first)) return {ok: false, ttftMs: first, tokens, decodeTps: 0, positions, reason: 'too_few_tokens'};
  return {ok: true, ttftMs: first, tokens, decodeTps: (tokens - 1) / ((last - first) / 1000), positions, decodeStart: start + first, decodeEnd: start + last};
}

/** Replay only on a held, idle witness using the original local batch and start offsets. */
export async function replayLoadBatch(hub: LoadTestHub, hotkey: string, batch: ReplayBatch) {
  const guard = hub.capacityObservation(hotkey);
  if (!guard?.uninterrupted()) return null;
  const controller = new AbortController();
  const chunks: unknown[] = [];
  let positions = 0;
  const timer = setTimeout(() => controller.abort(), LOAD.levelTimeoutMs);
  const watcher = setInterval(() => { if (!guard.uninterrupted()) controller.abort(); },100);
  try {
    const results = await Promise.all(batch.bodies.map(async (body,index) => {
      const delay = batch.offsets[index] - batch.offsets[0];
      if (delay > 0) await Bun.sleep(delay);
      if (controller.signal.aborted) return null;
      return runStream(hub,hotkey,body,controller.signal,index===batch.index ? frame => {
        if (positions >= 12) return;
        const entries = chunkPositions(frame).length;
        if (entries) { chunks.push(frame); positions += entries; }
      } : undefined);
    }));
    if (!guard.uninterrupted() || controller.signal.aborted || positions < 8 ||
        results.some(r=>!r?.ok) || Math.max(...results.map(r=>r!.decodeStart!)) >= Math.min(...results.map(r=>r!.decodeEnd!))) return null;
    return chunks;
  } finally { clearTimeout(timer); clearInterval(watcher); controller.abort(); }
}

export type LoadTestRecord = {hotkey: string; model: string; conclusive: boolean; proven: number; units: number; ceiling: number; advertised: number;
  hardware: string; reason: string | null; levels: LevelResult[]; group: string[]; output_check: 'pass' | 'fail' | 'unavailable' | 'skipped'};

export class LoadTester {
  private running = new Set<string>();
  private streams = 0;
  private hardwareSeen = new Map<string, {key: string; models: string[]; at: number}>();
  freeEligible(hotkey: string, model: string): boolean | undefined {
    if (this.now() >= Date.parse('2026-12-10T16:48:00Z')) return true;
    if (this.running.has(hotkey) || !this.result(hotkey, model)) return false;
    const hw = this.hardwareSeen.get(hotkey);
    if (!hw || this.now() - hw.at > 300_000) return undefined;
    return hw.models.includes(model) && hw.models.every(id=>!this.due(hotkey,id,hw.key));
  }
  private dueSince = new Map<string, number>();
  private cooldown = new Map<string, {hardware: string; until: number}>();
  private next = new Map<string, number>();
  private latest = new Map<string, Proven>();
  private timer?: ReturnType<typeof setInterval>;
  barMs: number = V2.ttftBarMs;

  constructor(private sql: SQL, private hub: LoadTestHub, private referee: Referee,
    private hardware: (hotkey: string) => Promise<Hardware | undefined>,
    private o: {ceilings?: Readonly<Record<string, number>>; floors?: Readonly<Record<string, number>>; now?: () => number;
      launchPin?: LaunchPin; startGapMs?: number; retest?: {hotkey:string; model:string; after:number}; log?: (e: Record<string, unknown>) => void; persons?: () => ReadonlyMap<string, string>} = {}) {}

  // Operator-installed binding to a specific registration and frozen offline
  // reference. Never learn a reference from the candidate during the test.
  private bootstrap(t: Target) {
    const pin = this.o.launchPin;
    if (!pin || t.model !== DS1214 || !inLaunch(pin.start,this.now()) || t.advertised < 4 || t.ceiling < 4) return;
    const fp = pin.fingerprint;
    if (fp.model !== DS1214 || fp.max_tokens !== 8 || fp.probes.length < 7 ||
        new Set(fp.probes.map(p=>p.id)).size !== fp.probes.length ||
        launchBinding(t.hotkey,t.hardware,fp) !== pin.binding) return;
    const hosts = this.hub.loadTestView().filter(h=>h.models.some(m=>m.id===DS1214 && m.verified));
    if (hosts.length === 1 && hosts[0].hotkey === t.hotkey) return fp;
  }

  // Short known answers cannot measure sustained decode. Run the full speed
  // ladder separately, then check every pinned answer within the same hold.
  private async checkLaunch(t: Target, fp: Fingerprint, live: () => boolean) {
    const remaining = [...fp.probes];
    const observed = new Map<string,Position[]>();
    const ctrl = new AbortController();
    const timer = setTimeout(()=>ctrl.abort(),LOAD.levelTimeoutMs);
    try {
      while (remaining.length && live() && !ctrl.signal.aborted) {
        const batch = Array.from({length:Math.min(4,remaining.length)},()=>remaining.splice(randomInt(remaining.length),1)[0]);
        const results = await Promise.allSettled(batch.map(async p=>{
          const positions: Position[] = [];
          for await (const chunk of this.hub.serveLoadTest(t.hotkey,probeBody(fp,p),ctrl.signal)) {
            positions.push(...chunkPositions(chunk));
            if (positions.length >= fp.max_tokens) break;
          }
          const got = positions.slice(0,fp.max_tokens);
          if (got.length===8 && p.positions.length===8 && got.every(q=>q.top.length===5 &&
              q.top.every(x=>Number.isFinite(x.logprob)))) observed.set(p.id,got);
        }));
        if (results.some(r=>r.status==='rejected')) return;
      }
      if (observed.size!==fp.probes.length || ctrl.signal.aborted || !live()) return;
      return scoreFingerprint(fp,observed);
    } finally { clearTimeout(timer); ctrl.abort(); }
  }

  private now() { return (this.o.now ?? Date.now)(); }
  private log(e: Record<string, unknown>) { (this.o.log ?? (x => console.info(JSON.stringify(x))))(e); }

  start(intervalMs = 60_000) {
    void this.refresh().catch(e => this.log({event: 'load_test_error', error: String(e?.message ?? e)}));
    this.timer = setInterval(() => void this.tick().catch(e => this.log({event: 'load_test_error', error: String(e?.message ?? e)})), intervalMs);
    this.timer.unref?.();
  }
  stop() { if (this.timer) clearInterval(this.timer); }

  private mismatchDue = new Map<string,number>();

  async refresh() {
    const at = this.now() + 1;
    const latest = await provenAt(this.sql, at);
    const failures = [...latest.values()].filter(r => r.reason === 'output_mismatch' && !r.legacyMismatch);
    const due = new Map<string,number>();
    if (failures.length) {
      // Only the first mismatch after a pass earns an expedited retry. Reconstruct
      // the deadline after restarts, including backoff for interrupted retries.
      const rows = await this.sql`WITH history AS (
        SELECT hotkey,model,hardware,tested_at,conclusive,reason,proven,output_check,
          row_number() OVER w AS attempt,
          count(*) FILTER (WHERE conclusive) OVER w AS result
        FROM subnet_load_tests
        WHERE hotkey IN ${this.sql(failures.map(r=>r.hotkey))}
          AND tested_at >= ${new Date(at - LOAD.maxAgeMs)} AND tested_at < ${new Date(at)}
        WINDOW w AS (PARTITION BY hotkey,model ORDER BY tested_at DESC,id DESC)
      )
      SELECT a.hotkey,a.model,a.hardware,a.tested_at,a.reason
      FROM history a JOIN history p USING (hotkey,model,hardware)
      WHERE a.attempt=1 AND p.conclusive AND p.result=2 AND p.proven>0 AND p.output_check='pass'`;
      for (const r of rows) {
        const k = r.hotkey+'|'+r.model;
        const last = latest.get(k);
        if (last?.reason !== 'output_mismatch' || last.legacyMismatch || last.hardware !== r.hardware) continue;
        const delay = r.reason === 'output_mismatch' ? LOAD.mismatchRetryMs :
          r.reason === 'decode_did_not_overlap' ? 10 * 60_000 : LOAD.inconclusiveRetryMs;
        due.set(k, new Date(r.tested_at).getTime() + delay);
      }
    }
    this.latest = latest;
    this.mismatchDue = due;
  }
  private async compareSample(target: Target, sample: Sample, exclude: Set<string>, audit: object[]) {
    const chunks = await this.referee(target.model, sample.body, exclude, sample.positions, target.hotkey, sample.batch).catch(() => null);
    if (chunks === 'unconfirmed_peer_mismatch') return chunks;
    if (!chunks) return 'unavailable';
    const aligned = Array.isArray(chunks) ? undefined : chunks;
    const trusted = aligned?.positions ?? positionsFromChunks(chunks as unknown[]).slice(0,12);
    const {metrics: m, verdict} = comparisonEvidence(trusted, sample.positions, aligned?.resumedAfter);
    const drift = target.model.startsWith('qwen/qwen4-35b-a3b') && !aligned &&
      m.reason === 'spread_mismatch' && m.compared === 12 && m.outside === 0 &&
      m.overlap >= 0.94 && m.distance > 0.5 && m.distance <= 1.25 &&
      trusted.every((p,i)=>p.token === sample.positions[i]?.token && greedyFive(p) && greedyFive(sample.positions[i]));
    audit.push({level: sample.level, compared: m.compared, outside: m.outside, overlap: m.overlap,
      distance: m.distance, exact: trusted.filter((p,i)=>p.token===sample.positions[i]?.token).length, verdict, drift});
    this.log({event: 'load_test_comparison', drift, concurrency: sample.level, resumed_after: aligned?.resumedAfter, hotkey: target.hotkey, model: target.model, sample: (sample.body.messages as {content: string}[])[0].content.match(/reference ([a-f0-9]+)/)?.[1], compared: m.compared,
      candidate_tokens: sample.positions.slice(0, 12).map(x => x.token.slice(0, 80)), referee_tokens: trusted.map(x => x.token.slice(0, 80)),
      referee_positions: trusted.length, overlap: m.overlap, distance: m.distance, outside: m.outside, reason: m.reason});
    return drift ? 'matched_text_drift' : verdict;
  }

  /** Latest conclusive result per `hotkey|model`, for the public lookup. */
  result(hotkey: string, model: string) { return this.latest.get(`${hotkey}|${model}`); }

  private requested(hotkey: string, model: string) {
    const request = this.o.retest;
    const key = `${hotkey}|${model}`;
    return !!request && request.hotkey === hotkey && request.model === model &&
      (this.latest.get(key)?.testedAt ?? 0) < request.after && !this.next.has(key);
  }

  /** Due when untested on the current hardware, or past its randomized re-test time. Missing overlap retries after 10 minutes, other inconclusive attempts after 30. */
  due(hotkey: string, model: string, hardware: string) {
    const k = `${hotkey}|${model}`, last = this.latest.get(k), now = this.now();
    const cooldown = this.cooldown.get(k);
    if (cooldown?.hardware === hardware && now < cooldown.until) return false;
    if (this.requested(hotkey,model)) return true;
    const retryAt = this.mismatchDue.get(k);
    if (retryAt !== undefined && last?.hardware === hardware) return now >= retryAt;
    const at = this.next.get(k) ?? (last && !last.legacyMismatch ? last.testedAt + LOAD.retestMinMs + randomInt(LOAD.retestMaxMs - LOAD.retestMinMs) : 0);
    this.next.set(k, at);
    return !last || last.hardware !== hardware || now >= at;
  }

  /** One scheduling pass: start at most LOAD.maxGroups groups, each of co-located hotkeys tested together. */
  async tick() {
    if (this.running.size >= LOAD.maxGroups) return;
    await this.refresh();
    const view = this.hub.loadTestView();
    const due: Target[] = [];
    for (const k of this.hardwareSeen.keys()) if (!view.some(m => m.hotkey === k)) this.hardwareSeen.delete(k);
    for (const m of view) {
      if (this.running.has(m.hotkey)) continue;
      const hw = await this.hardware(m.hotkey);
      if (!hw) { this.hardwareSeen.delete(m.hotkey); continue; }
      this.hardwareSeen.set(m.hotkey, {key:hw.key, models:m.models.filter(s=>s.verified && specOf(s.id)).map(s=>s.id), at:this.now()});
      const ceiling = ceilingUnits(hw.classes, this.o.ceilings);
      for (const slot of m.models) {
        if (!slot.verified || !specOf(slot.id) || !this.due(m.hotkey, slot.id, hw.key)) continue;
        due.push({hotkey: m.hotkey, model: slot.id, advertised: slot.max, ceiling, hardware: hw.key});
      }
    }
    if (!due.length) return;
    const now = this.now();
    for (const t of due) if (!this.dueSince.has(t.hotkey)) this.dueSince.set(t.hotkey, now);
    // Give prior correctness failures their first upgraded retest before regular due work.
    // Once attempted, normal backoff and oldest-due ordering apply.
    const priority = (t: Target) => {
      const key = `${t.hotkey}|${t.model}`;
      return this.requested(t.hotkey,t.model) ? 2 : this.latest.get(key)?.legacyMismatch ? 1 : 0;
    };
    due.sort((a, b) => priority(b) - priority(a) || this.dueSince.get(a.hotkey)! - this.dueSince.get(b.hotkey)! || randomInt(3) - 1);
    const persons = this.o.persons?.() ?? new Map<string, string>();
    const personOf = (m: LoadTestMiner | undefined) => m?.owner ? persons.get(m.owner) ?? m.owner : undefined;
    for (const first of due) {
      if (this.running.size >= LOAD.maxGroups) break;
      if (this.running.has(first.hotkey)) continue;
      const me = view.find(m => m.hotkey === first.hotkey);
      // Hotkeys that share an address, a coldkey or a person are tested at the same time, so one GPU cannot answer for two.
      const mates = view.filter(m => m.hotkey !== first.hotkey && !this.running.has(m.hotkey) &&
        ((me?.ip && m.ip === me.ip) || (me?.owner && m.owner === me.owner) || (personOf(me) && personOf(m) === personOf(me))));
      const group: Target[] = [first];
      for (const m of mates) {
        if (group.length >= LOAD.maxGroupSize) break;
        const hw = await this.hardware(m.hotkey);
        const slot = m.models.find(s => s.verified && s.id === first.model) ?? m.models.find(s => s.verified && specOf(s.id));
        if (hw && slot) group.push({hotkey: m.hotkey, model: slot.id, advertised: slot.max, ceiling: ceilingUnits(hw.classes, this.o.ceilings), hardware: hw.key});
      }
      const members = group.map(t => view.find(m => m.hotkey === t.hotkey)!);
      const busy = members.some(m => m.busy || m.models.some(s => s.active > 0 || s.holding));
      const bootstrap = group.length === 1 && !!this.bootstrap(first);
      const drain = busy && (bootstrap || now - this.dueSince.get(first.hotkey)! >= LOAD.drainAfterMs);
      if (busy && !drain) continue;
      // Don't take the last free miner of a model away from customers, unless the test has been overdue for 6 hours
      // (otherwise a model's only miner could never prove anything). The test then takes about a minute.
      const models = new Set(group.map(t => t.model));
      const inGroup = new Set(group.map(t => t.hotkey));
      const overdue = now - this.dueSince.get(first.hotkey)! >= LOAD.drainAfterMs;
      if (!bootstrap && !overdue && [...models].some(model => !view.some(m => !inGroup.has(m.hotkey) && !this.running.has(m.hotkey) && !m.busy &&
        m.models.some(s => s.id === model && s.verified && !s.holding && s.active < s.max)))) continue;
      const needed = group.reduce((n, t) => n + Math.min(LOAD.maxLevel, ceilingConcurrency(t.model, t.ceiling), t.advertised), 0);
      if (this.streams + needed > LOAD.maxStreams) continue;
      group.forEach(t => this.running.add(t.hotkey));
      void this.runGroup(group, drain).finally(() => group.forEach(t => this.running.delete(t.hotkey)));
    }
  }

  /** Test a group in lockstep: every member climbs its own ladder at the same time. Results are stored per member. */
  async runGroup(group: Target[], drain = false): Promise<LoadTestRecord[]> {
    const holds = await Promise.all(group.map(t => this.hub.holdForCheck(t.hotkey, drain ? LOAD.drainWaitMs : 0)));
    const keys = group.map(t => t.hotkey);
    const records: LoadTestRecord[] = [];
    try {
      if (!holds.every(h => h.idle)) {
        this.log({event: 'load_test_skipped', hotkeys: keys, reason: 'busy'});
        for (const t of group) this.cooldown.set(`${t.hotkey}|${t.model}`, {hardware: t.hardware, until: this.now() + LOAD.inconclusiveRetryMs});
        return records;
      }
      const guards = keys.map(k => this.hub.capacityObservation(k));
      const fp = group.length === 1 ? this.bootstrap(group[0]) : undefined;
      let launchScore: ReturnType<typeof scoreFingerprint> | undefined;
      const ladders = group.map(t => ladder(t.model, t.ceiling, fp ? 4 : t.advertised));
      const state = group.map(() => ({levels: [] as LevelResult[], stopped: false, samples: [] as (Sample & {reserve?: Sample})[]}));
      let interrupted = false;
      const reserved = ladders.reduce((n, l) => n + (l.at(-1) ?? 0), 0);
      this.streams += reserved;
      try {
        for (let step = 0; step < Math.max(0, ...ladders.map(l => l.length)); step++) {
          const live = group.map((_, i) => !state[i].stopped && step < ladders[i].length ? i : -1).filter(i => i >= 0);
          if (!live.length) break;
          // Members that already stopped keep their proven load running, so the others are tested under the group's combined load.
          const background = group.map((_, i) => !live.includes(i) && provenLevel(state[i].levels) > 0 ? i : -1).filter(i => i >= 0);

          const levels = [...live, ...background].map(i => live.includes(i) ? ladders[i][step] : provenLevel(state[i].levels));
          // The earliest stream needs enough work to still be decoding when the last one starts.
          const streamsInGroup = levels.reduce((total, level) => total + level, 0);
          const gap = launchGap(streamsInGroup, this.o.startGapMs ?? 500);
          const spread = (streamsInGroup - 1) * gap;
          const tokenBudget = Math.min(4096, LOAD.maxTokens + Math.ceil(spread * .15));
          const jobs = [...live, ...background].map((i, n) => {
            const level = levels[n];
            return {i, level, bodies: Array.from({length: level}, () => syntheticBody(group[i].model, tokenBudget, spread > 0))};
          });
          // Round-robin start order: when members share hardware, contention lands on all of them, not on whoever started last.
          const order: {job: number; k: number}[] = [];
          for (let k = 0; k < Math.max(...jobs.map(j => j.level)); k++) jobs.forEach((j, n) => { if (k < j.level) order.push({job: n, k}); });
          const ctrl = new AbortController();
          const floor = Math.min(...jobs.map(j => (this.o.floors ?? DECODE_FLOORS)[group[j.i].model] ?? 12));
          const timer = setTimeout(() => ctrl.abort(), Math.max(LOAD.levelTimeoutMs, tokenBudget * 1000 / floor + this.barMs) + spread);
          const scheduledAt = performance.now();
          const watch = setInterval(() => { if (guards.some(g => !g?.uninterrupted())) ctrl.abort(); }, 100);
          let results: (Awaited<ReturnType<typeof runStream>> & {offset: number})[];
          try {
            results = await Promise.all(order.map(async (o, index) => {
              if (index && gap) await Bun.sleep(index * gap);
              let offset = Math.round(performance.now() - scheduledAt);
              if (ctrl.signal.aborted) return {ok:false, ttftMs:Infinity, tokens:0, decodeTps:0, positions:[], offset, reason:'aborted'};
              const result = await runStream(this.hub, group[jobs[o.job].i].hotkey, jobs[o.job].bodies[o.k], ctrl.signal,undefined,
                at=>{offset=Math.round(at-scheduledAt);});
              return {...result,offset};
            }));
          } finally { clearTimeout(timer); clearInterval(watch); ctrl.abort(); }
          // Customer work or a disconnect during the level is missing evidence, not a failure.
          if (guards.some(g => !g?.uninterrupted())) { interrupted = true; break; }
          jobs.forEach((j, n) => {
            const streams = order.map((o, x) => o.job === n ? results[x] : undefined).filter(Boolean) as typeof results;
            const r = evaluateLevel(j.level, streams, this.barMs, (this.o.floors ?? DECODE_FLOORS)[group[j.i].model] ?? 12);
            r.start_offsets_ms = streams.map(stream => stream.offset);
            r.planned_offsets_ms = order.flatMap((o,k)=>o.job===n?[k*gap]:[]);
            if (r.pass && j.level > 1 && Math.max(...streams.map(stream => stream.decodeStart!)) >= Math.min(...streams.map(stream => stream.decodeEnd!))) {
              r.pass = false;
              r.reason = 'decode_did_not_overlap';
            }
            const st = state[j.i];
            if (!live.includes(j.i)) { if (!r.pass) st.levels.push({...r, reason: r.reason==='decode_did_not_overlap' ? r.reason : 'contended'}); return; }
            st.levels.push(r);
            const ok = streams.map((x, k) => ({x, k})).filter(y => y.x.ok && y.x.positions.length >= 8);
            if (ok.length) {
              const take = (): Sample => {
                const [pick] = ok.splice(randomInt(ok.length), 1);
                return {body: j.bodies[pick.k], positions: pick.x.positions, level: j.level, batch:{bodies:j.bodies,offsets:streams.map(x=>x.offset),index:pick.k}};
              };
              const primary = take();
              st.samples.push({...primary, reserve: ok.length ? take() : undefined});
            }
            if (!r.pass) st.stopped = true;
          });
        }
        if (fp && !interrupted && provenLevel(state[0].levels) === 4)
          launchScore = await this.checkLaunch(group[0],fp,()=>!!guards[0]?.uninterrupted());
      } finally { this.streams -= reserved; }
      const exclude = new Set(keys);
      for (const [i, t] of group.entries()) {
        const s = state[i];
        const audit: object[] = [];
        let proven = provenLevel(s.levels);
        let output: LoadTestRecord['output_check'] = 'skipped', reason: string | null = s.levels.find(l => !l.pass)?.reason ?? null;
        // Lack of overlapping decode cannot isolate a dispatch delay, short output,
        // or a serialized worker. It proves no new level and cannot erase a
        // previous conclusive result. Retry missing overlap after ten minutes.
        const overlapMissing = s.levels.some(l=>l.reason==='decode_did_not_overlap');
        let conclusive = !interrupted && !overlapMissing;
        if (overlapMissing) reason = 'decode_did_not_overlap';
        // A verified lower level can unlock trials only. Keep conclusive=false so
        // settlement never upgrades or replaces proof on missing overlap.
        const partial = !interrupted && overlapMissing && proven >= 2 &&
          s.samples.some(x=>x.level===proven) && s.samples.some(x=>x.level<proven);
        if (fp) {
          const pass = conclusive && proven === 4 && launchScore?.pass && launchScore.compared >= fp.probes.length * 7 &&
            (await this.hardware(t.hotkey))?.key === t.hardware && this.bootstrap(t) && guards[i]?.uninterrupted();
          audit.push({source:'launch_fingerprint', probes:fp.probes.length, ...launchScore});
          output = pass ? 'pass' : 'unavailable';
          if (!pass) {
            conclusive = false;
            proven = 0;
            reason ??= 'insufficient_comparison';
          }
        } else if ((conclusive || partial) && proven > 0) {
          // Two sampled outputs: one from the highest passed level, one at random. Both must agree with the referee.
          const top = s.samples.filter(x => x.level === proven), rest = s.samples.filter(x => x.level <= proven);
          const first = top[randomInt(Math.max(1, top.length))] ?? rest.at(-1);
          const others = rest.filter(sample => sample !== first);
          const picks = [first, others.length ? others[randomInt(others.length)] : undefined];
          output = 'pass';
          let earlyContradiction = false, drift = false, passed = false;
          for (const sample of picks) {
            if (!sample) continue;
            let verdict = await this.compareSample(t, sample, exclude, audit);
            // Only compatible distributions that diverged early qualify for a reserve.
            // It was selected at the same load before consulting any reviewer.
            if (verdict === 'compatible_short_prefix' && sample.reserve)
              verdict = await this.compareSample(t, sample.reserve, exclude, audit);
            if (verdict === 'pass') { passed = true; continue; }
            if (verdict === 'matched_text_drift') {
              if (drift) { output = 'fail'; break; }
              drift = true;
              continue;
            }
            if (verdict === 'early_outside_top5') {
              // Two distinct sampled inputs must reproduce an early out-of-distribution
              // token. A second comparison on the same input cannot supply this evidence.
              if (earlyContradiction) { output = 'fail'; break; }
              earlyContradiction = true;
              output = 'unavailable';
              reason = 'insufficient_comparison';
              continue;
            }
            output = verdict === 'fail' ? 'fail' : 'unavailable';
            if (verdict === 'compatible_short_prefix' || verdict === 'insufficient_comparison') reason = 'insufficient_comparison';
            if (verdict === 'unconfirmed_peer_mismatch') reason = verdict;
            break;
          }
          if (drift && output !== 'fail') {
            // Require an independent passing sample. Bound deferrals across restarts
            // and hardware swaps so repeated drift cannot preserve an old result.
            const previous = passed && conclusive && await this.sql`SELECT 1 FROM subnet_load_tests
              WHERE hotkey=${t.hotkey} AND model=${t.model} AND reason='matched_text_drift'
                AND tested_at >= ${new Date(this.now()-86_400_000)} LIMIT 1`;
            if (previous && !previous.length) {
              output = 'unavailable';
              reason = 'matched_text_drift';
            } else output = 'fail';
          }
          if (output === 'unavailable') conclusive = false;
          if (partial && output === 'pass') reason = 'verified_lower_level';
          if (output === 'fail') { proven = 0; reason = 'output_mismatch'; }
        }
        if (!t.ceiling) reason = 'unknown_gpu_class';
        else if (!ladders[i].length) reason = 'no_testable_level';
        const units = provenUnits(t.model, proven, t.ceiling);
        const rec: LoadTestRecord = {hotkey: t.hotkey, model: t.model, conclusive, proven, units, ceiling: t.ceiling, advertised: t.advertised,
          hardware: t.hardware, reason: interrupted ? 'interrupted' : reason, levels: s.levels, group: keys, output_check: output};
        records.push(rec);
        await this.sql`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,reason,output_check,levels,group_hotkeys)
          VALUES(${t.hotkey},${t.model},${new Date(this.now())},${conclusive},${proven},${units},${t.ceiling},${t.advertised},${t.hardware},${rec.reason},${output},
          ${JSON.stringify(s.levels.map((level, i) => i === 0 && audit.length ? {...level, comparisons: audit, ...(output === 'fail' ? {comparison_version: 9} : {})} : level))}::text::jsonb,${JSON.stringify(keys)}::text::jsonb)`;
        const k = `${t.hotkey}|${t.model}`;
        const retry = overlapMissing && !interrupted ? 10 * 60_000 : LOAD.inconclusiveRetryMs;
        this.next.set(k, conclusive ? this.now() + LOAD.retestMinMs + randomInt(LOAD.retestMaxMs - LOAD.retestMinMs) : this.now() + retry);
        if (conclusive) {
          this.cooldown.delete(k);
          this.dueSince.delete(t.hotkey);
        } else this.cooldown.set(k, {hardware: t.hardware, until: this.now() + retry});
        this.log({event: 'load_test', hotkey: t.hotkey, model: t.model, conclusive, proven, units, ceiling: t.ceiling, reason: rec.reason, output_check: output,
          levels: s.levels.map(l => `${l.level}:${l.pass ? 'ok' : l.reason}`), start_offsets_ms: s.levels.map(l=>l.start_offsets_ms), planned_offsets_ms: s.levels.map(l=>l.planned_offsets_ms), group: keys.length});
      }
      await this.refresh();
      return records;
    } finally { holds.forEach(h => h.release()); }
  }
}
