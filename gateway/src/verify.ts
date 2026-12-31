import { DS1214 } from './deepseek1214';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Token-spread model verification.
 *
 * A fingerprint is a trusted reference run of a model: for each hidden probe prompt, the greedy
 * tokens and the top-5 log-probabilities at every generated position. A miner is probed with the
 * same prompts (temperature 0, top_logprobs 5) and compared position by position.
 *
 * Greedy decoding on different GPUs can legitimately diverge once two candidates are nearly tied,
 * and after the first divergence the continuations are unrelated. So positions are compared only
 * along the shared prefix, and "top1" measures how far that prefix reaches.
 */
export interface TopToken { token: string; logprob: number }
export interface Position { token: string; top: TopToken[]; logprob?: number }
export interface Probe { id: string; messages: { role: string; content: string }[]; positions: Position[] }
export interface Thresholds { top1: number; overlap: number; distance: number }
/** `hardware` names the GPU class the reference was captured on. A model may have several references
 *  (one per GPU class whose kernels give slightly different numbers): the first is primary and the
 *  rest are in `variants`. All of them use the same probe prompts, so one probe run is scored against each. */
export interface Fingerprint { model: string; max_tokens: number; thresholds: Thresholds; probes: Probe[]; hardware?: string; variants?: Fingerprint[];
  /** Per-model override of SEED_BOUNDS, for configs whose runs drift more (speculative decoding, FP4 KV cache). */
  seed_bounds?: Thresholds }
export interface Score { top1: number; overlap: number; distance: number; compared: number; pass: boolean; reason?: string; reference?: string }

export const DEFAULT_THRESHOLDS: Thresholds = { top1: 0.9, overlap: 0.7, distance: 0.35 };
const MIN_COMPARED = 8;

export function loadFingerprints(dir: string): Map<string, Fingerprint> {
  const out = new Map<string, Fingerprint>();
  if (!existsSync(dir)) return out;
  // Sorted so `model.json` (the primary) comes before `model@gpu.json` variants.
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const fp = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Fingerprint;
    fp.thresholds = { ...DEFAULT_THRESHOLDS, ...fp.thresholds };
    fp.hardware ??= file.includes('@') ? file.slice(file.indexOf('@') + 1, -5) : undefined;
    const primary = out.get(fp.model);
    if (!primary) { out.set(fp.model, fp); continue; }
    if (!sameProbes(primary, fp)) throw new Error(`fingerprint ${file}: probes differ from the primary reference for ${fp.model}`);
    (primary.variants ??= []).push(fp);
  }
  return out;
}

export function sameProbes(a: Fingerprint, b: Fingerprint) {
  return a.max_tokens === b.max_tokens && a.probes.length === b.probes.length &&
    a.probes.every((p, i) => p.id === b.probes[i].id && JSON.stringify(p.messages) === JSON.stringify(b.probes[i].messages));
}

/** Close to the primary reference but outside its thresholds: same model on GPUs whose kernels round
 *  differently. A wrong or reasoning-first model scores far lower (top1 ~0, overlap < 0.1). */
export const SEED_BOUNDS: Thresholds = { top1: 0.5, overlap: 0.8, distance: 0.6 };
export const MAX_SEEDED_PER_MODEL = 8;
/** Thresholds for a GPU-type reference seeded by a miner: two machines with the same card still drift
 *  apart (driver/CUDA build and run-to-run noise), so the limits are looser: honest RTX 5090s measure
 *  distance 0.13-0.45 and overlap 0.85-0.93, while a different model scores top1 ~0 and overlap < 0.1. */
export const seededThresholds = (primary: Thresholds): Thresholds => ({ top1: Math.min(primary.top1, 0.75),
  overlap: Math.min(primary.overlap, 0.82), distance: Math.max(primary.distance, 0.5) });
export function nearPrimary(fp: Fingerprint, observed: Map<string, Position[]>): boolean {
  const r = scoreFingerprint({ ...fp, thresholds: fp.seed_bounds ?? SEED_BOUNDS }, observed);
  return r.pass && fp.probes.every(p => (observed.get(p.id)?.length ?? 0) >= Math.min(p.positions.length, fp.max_tokens) / 2);
}
/** One GPU type per chip: the RTX PRO 6000 editions (Server, Workstation, Max-Q) share one reference, as do the RTX PRO 5000 Blackwell editions (48 GB, 72 GB). */
/** A second reference of a type is stored as e.g. `rtx5090ref2`. */
export const gpuType = (hardware: string) => {
  const h = hardware.replace(/ref\d+$/, '');
  return h.startsWith('rtxpro6000') ? 'rtxpro6000' : h.startsWith('rtxpro5000') ? 'rtxpro5000' : h;
};
/** References per GPU type: one machine's driver/CUDA build can differ enough from another's that a
 *  second honest reference of the same type is needed. */
export const MAX_SEEDED_PER_GPU = 3;
export const referenceCount = (fp: Fingerprint, hardware: string) =>
  [fp.hardware, ...(fp.variants ?? []).map(v => v.hardware)].filter(h => h !== undefined && gpuType(h) === gpuType(hardware)).length;
/** A fingerprint shipped with prompts but no positions: the first host that passes the sanity checks
 *  becomes the primary reference (see Hub.adoptFirstHost). Revoke it by deleting its subnet_references row
 *  and restarting the gateway. */
export const awaitingFirstHost = (fp: Fingerprint) => fp.probes.length > 0 && fp.probes.every(p => p.positions.length === 0);
/** Every probe produced at least `max_tokens` positions, each with 5+ alternatives: a real logprob stream. */
export const usableAsReference = (fp: Fingerprint, observed: Map<string, Position[]>) =>
  fp.probes.every(p => { const got = observed.get(p.id) ?? []; return got.length >= fp.max_tokens && got.every(x => x.top.length >= 5); });
/** Turn a first-host capture into the primary reference (in place, so every holder of `fp` sees it). */
export function adoptPrimary(fp: Fingerprint, ref: Fingerprint) {
  fp.probes = ref.probes; fp.hardware = ref.hardware; fp.thresholds = seededThresholds(fp.thresholds);
}
export const hasReference = (fp: Fingerprint, hardware: string) => referenceCount(fp, hardware) > 0;

/** Score against every reference for the model; the first that passes wins, else the closest failure. */
export function scoreAny(fp: Fingerprint, observed: Map<string, Position[]>, only?: string[]): Score {
  let best: Score | null = null;
  for (const ref of [fp, ...(fp.variants ?? [])]) {
    const r = { ...scoreFingerprint(only ? { ...ref, probes: ref.probes.filter(p => only.includes(p.id)) } : ref, observed), reference: ref.hardware ?? 'primary' };
    if (r.pass) return r;
    if (!best || r.top1 + r.overlap > best.top1 + best.overlap) best = r;
  }
  return best!;
}

/** Logprob entries read from one chunk. A real chunk carries one token (a few when a parser buffers them);
 *  anything beyond this is junk a miner sent to burn gateway CPU, and is ignored. */
export const MAX_POSITIONS_PER_CHUNK = 256;
/** Fewer compared positions than this decide nothing in a spot check, so a billed reply must carry at least this many. */
export const MIN_SPOT_POSITIONS = 4;
const MAX_TOP = 20;
/** A log-probability: finite and at most 0 (a little over 0 is float rounding of a certain token). */
const validLogprob = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v <= 1e-3;

/** The validated logprob positions of one streamed chunk (choice 0 only, n = 1). An entry counts only with a
 *  string token and, if it carries one, a finite logprob <= 0. Billing and spot checks both read this, so a
 *  position that is billed is a position that can be checked. */
const validEntry = (p: any) => !!p && typeof p === 'object' && typeof p.token === 'string' && (p.logprob === undefined || validLogprob(p.logprob));
const validTop = (t: any) => typeof t?.token === 'string' && validLogprob(t?.logprob);
const bytesOf = (v: unknown) => Array.isArray(v) && v.length <= 64 && v.every(b => Number.isInteger(b) && b >= 0 && b < 256) ? { bytes: v as number[] } : {};
/** One logprob entry as the gateway reads it (and passes it on to a customer who asked for logprobs). */
export interface LogprobEntry { token: string; logprob?: number; bytes?: number[]; top: { token: string; logprob: number; bytes?: number[] }[] }

/** The validated logprob entries of one streamed chunk: choice 0 only (n = 1), at most MAX_POSITIONS_PER_CHUNK.
 *  An entry counts only with a string token and, if it carries one, a finite logprob <= 0. This is the only parser:
 *  billing, spot checks, admission probes and what a customer is sent all read it, so they cannot disagree. */
export function logprobEntries(chunk: unknown): LogprobEntry[] {
  const content = (chunk as any)?.choices?.[0]?.logprobs?.content;
  if (!Array.isArray(content)) return [];
  const out: LogprobEntry[] = [];
  for (const p of content.slice(0, MAX_POSITIONS_PER_CHUNK)) {
    if (!validEntry(p)) continue;
    const top = Array.isArray(p.top_logprobs) ? p.top_logprobs.slice(0, MAX_TOP).filter(validTop)
      .map((t: any) => ({ token: t.token, logprob: t.logprob, ...bytesOf(t.bytes) })) : [];
    out.push({ token: p.token, ...(p.logprob !== undefined ? { logprob: p.logprob } : {}), ...bytesOf(p.bytes), top });
  }
  return out;
}
export const chunkPositions = (chunk: unknown): Position[] =>
  logprobEntries(chunk).map(e => ({ token: e.token, top: e.top.map(t => ({ token: t.token, logprob: t.logprob })) }));

/** Extract per-position top tokens from streamed OpenAI chat chunks (choice 0). */
export function positionsFromChunks(chunks: unknown[]): Position[] {
  const out: Position[] = [];
  for (const chunk of chunks) for (const p of chunkPositions(chunk)) out.push(p);
  return out;
}

export function compareProbe(reference: Position[], observed: Position[], tailFloor?: number, resumedAfter?: number) {
  let prefix = 0, overlapSum = 0, distSum = 0, distN = 0;
  const n = Math.min(reference.length, observed.length);
  for (let i = 0; i < n; i++) {
    const ref = reference[i], got = observed[i];
    const refSet = new Map(ref.top.map(t => [t.token, t.logprob]));
    const gotSet = new Map(got.top.map(t => [t.token, t.logprob]));
    const union = new Set([...refSet.keys(), ...gotSet.keys()]);
    if (tailFloor !== undefined) for (const token of union) {
      if (token !== ref.token && token !== got.token &&
          Math.max(refSet.get(token) ?? -Infinity, gotSet.get(token) ?? -Infinity) < tailFloor) union.delete(token);
    }
    let shared = 0;
    for (const token of union) if (refSet.has(token) && gotSet.has(token)) {
      shared++; distSum += Math.abs(gotSet.get(token)! - refSet.get(token)!); distN++;
    }
    overlapSum += union.size ? shared / union.size : 0;
    prefix++;
    if (ref.token !== got.token && i + 1 !== resumedAfter) break;
  }
  return { prefix, reachable: reference.length, overlapSum, distSum, distN };
}

export function scoreFingerprint(fp: Fingerprint, observed: Map<string, Position[]>): Score {
  let agreed = 0, reachable = 0, compared = 0, overlap = 0, dist = 0, distN = 0;
  for (const probe of fp.probes) {
    const got = observed.get(probe.id);
    if (!got || !got.length) return { top1: 0, overlap: 0, distance: Infinity, compared: 0, pass: false, reason: `no_logprobs:${probe.id}` };
    const r = compareProbe(probe.positions, got);
    // The last compared position may be the divergent one: compared, but not agreeing.
    const diverged = r.prefix > 0 && probe.positions[r.prefix - 1].token !== got[r.prefix - 1].token;
    agreed += r.prefix - (diverged ? 1 : 0);
    reachable += r.reachable; compared += r.prefix;
    overlap += r.overlapSum; dist += r.distSum; distN += r.distN;
  }
  const score = {
    top1: reachable ? agreed / reachable : 0,
    overlap: compared ? overlap / compared : 0,
    distance: distN ? dist / distN : Infinity,
    compared,
  };
  const t = fp.thresholds;
  if (reachable < MIN_COMPARED) return { ...score, pass: false, reason: 'too_few_positions' };
  const pass = score.top1 >= t.top1 && score.overlap >= t.overlap && score.distance <= t.distance;
  return { ...score, pass, reason: pass ? undefined : 'spread_mismatch' };
}

/**
 * The exact request shape a miner receives for every job: customer traffic, admission and re-verification
 * probes, verifier re-runs and liveness checks all go through here, so a miner cannot tell them apart
 * by their fields. The gateway stops reading once it has what it needs (and cancels the rest).
 */
export function minerRequest(body: Record<string, unknown>, maxTokens: number, topLogprobs = 5) {
  // Only what generation needs: nothing that identifies the customer (user, metadata, ...) reaches a miner.
  const kept: Record<string, unknown> = Object.fromEntries(GENERATION_FIELDS.filter(k => body[k] !== undefined).map(k => [k, body[k]]));
  // No stop sequences requested. Some servers distinguish [] or null from omission.
  if (kept.stop == null || (Array.isArray(kept.stop) && kept.stop.length === 0)) delete kept.stop;
  if ('reasoning_effort' in kept) {
    const effort = minerEffort(kept.reasoning_effort, body.model);
    if (effort === undefined) delete kept.reasoning_effort; else kept.reasoning_effort = effort;
  }
  if (body.model === DS1214) {
    const opts = body.chat_template_kwargs as Record<string,unknown> | undefined;
    const reasoning = body.reasoning as Record<string,unknown> | undefined;
    const raw = kept.reasoning_effort ?? minerEffort(reasoning?.effort ?? reasoning?.enabled ??
      opts?.reasoning_effort ?? opts?.thinking ?? opts?.enable_thinking);
    const effort = raw === 'max' || raw === 'xhigh' ? 'max' : raw === 'high' ? 'high' : raw && raw !== 'none' ? 'low' : 'none';
    kept.chat_template_kwargs = {thinking: effort !== 'none', reasoning_effort: effort};
    delete kept.reasoning_effort;
  }
  return { ...kept, stream: true, max_tokens: maxTokens, stream_options: { include_usage: true }, logprobs: true, top_logprobs: topLogprobs };
}
const MINER_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const QWEN4_MODELS = new Set(['qwen/qwen4-35b-a3b', 'qwen/qwen4-35b-a3b-uncensored', 'qwen/qwen4-35b-a3b-abliterated']);
// Qwen4 uses low, high and xhigh on the wire. Its pinned template defaults to
// off when the field is absent. Top-level "off" fails on deployed servers.
// Round medium down to keep reasoning enabled without raising the budget.
const QWEN4_EFFORT: Readonly<Record<string, string | undefined>> = {
  none: undefined, minimal: 'low', low: 'low', medium: 'low', high: 'high', xhigh: 'xhigh', max: 'xhigh',
};

/** Normalize aliases before applying the selected model's supported effort levels. */
export function minerEffort(value: unknown, model?: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  let effort = String(value).trim().toLowerCase();
  if (['off', 'false', 'disabled', 'disable', '0', 'no'].includes(effort)) effort = 'none';
  else if (['on', 'true', 'enabled', 'enable', '1', 'yes'].includes(effort)) effort = 'medium';
  if (!MINER_EFFORTS.has(effort)) return undefined;
  // The pinned Qwen3.8 template accepts only low, medium and xhigh.
  // Omission preserves thinking-off. Round high down to avoid increasing the budget.
  if (model === 'qwen/qwen3.8-27b-uncensored') {
    if (effort === 'none') return undefined;
    if (effort === 'minimal') return 'low';
    if (effort === 'high') return 'medium';
    if (effort === 'max') return 'xhigh';
  }
  return typeof model === 'string' && QWEN4_MODELS.has(model) ? QWEN4_EFFORT[effort] : effort;
}

const GENERATION_FIELDS = ['model', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'reasoning_effort',
  'temperature', 'top_p', 'top_k', 'min_p', 'frequency_penalty', 'presence_penalty', 'repetition_penalty', 'seed', 'stop', 'logit_bias'];

/** Output limits seen on real traffic (the gateway default is 4096). Probes pick one, then stop early. */
const COMMON_MAX_TOKENS = [1024, 2048, 4096, 4096, 4096, 8192];
export const realisticMaxTokens = (atLeast: number, random = Math.random) =>
  Math.max(atLeast, COMMON_MAX_TOKENS[Math.floor(random() * COMMON_MAX_TOKENS.length)]);

/** Request body for one probe: greedy, shaped exactly like customer traffic. Read `fp.max_tokens` positions. */
export const probeBody = (fp: Fingerprint, probe: Probe) =>
  minerRequest({ model: fp.model, messages: probe.messages, temperature: 0 }, realisticMaxTokens(fp.max_tokens));

/** A trusted re-run of a request: greedy, so two verifiers (and the reference) produce the same tokens and a
 *  comparison runs past the customer's sampling noise. Penalties and logit bias still apply: they change the logits. */
export function greedy(body: Record<string, unknown>): Record<string, unknown> {
  const { seed: _seed, top_p: _p, top_k: _k, min_p: _m, ...rest } = body;
  return { ...rest, temperature: 0 };
}

export interface Agreement { pass: boolean; compared: number; overlap: number; distance: number; outside: number; reason?: string }

/**
 * Spot-check comparison of a miner's reply with a trusted re-run (verifier or reference) of the same
 * prompt. The customer may have sampled (temperature > 0), so the miner's token at a position need not
 * be the verifier's greedy token. What must hold at every position up to and including the first
 * divergence: the miner's chosen token is in the verifier's top-5, and the two top-5 distributions
 * overlap with close log-probabilities. After a divergence the contexts differ, so comparison stops.
 */
export function agreement(trusted: Position[], miner: Position[], t: Thresholds = DEFAULT_THRESHOLDS, tailFloor?: number, resumedAfter?: number): Agreement {
  if (!trusted.length || !miner.length) return { pass: false, compared: 0, overlap: 0, distance: Infinity, outside: 0, reason: 'no_logprobs' };
  const r = compareProbe(trusted, miner, tailFloor, resumedAfter);
  let outside = 0;
  for (let i = 0; i < r.prefix; i++) if (!trusted[i].top.some(x => x.token === miner[i].token)) outside++;
  const overlap = r.overlapSum / r.prefix, distance = r.distN ? r.distSum / r.distN : Infinity;
  const pass = outside === 0 && overlap >= t.overlap && distance <= t.distance;
  return { pass, compared: r.prefix, overlap, distance, outside, reason: pass ? undefined : outside ? 'token_outside_top5' : 'spread_mismatch' };
}
