import { ApiError } from './lib/errors';
import { AdmissionComparison } from './admission-comparison';
import { rejectionDetail, type Detail } from './rejection-audit';
import type { RecoveryTicket } from './qualification-controller';
import { DS1214, operatorAllowed, validSize } from './deepseek1214';
import { rosterPreference, type RoutedMember } from './paid-roster';
import { isBlockedMiner } from './miner-bans';
import { PassivePair, type StreamTap } from './passive-pair';
import { CAPACITY_PILOT_VERSION, supportsCapacityPilot, type GpuWorkPilot } from './gpu-work-pilot';
import type { CapacitySlot } from './pair-checks';
import { type RetryEvidence, dispatchRule, RouteHealth, deadlineReason, generatedDelta, decodeRate, median } from './route-health';
import type { OpenDevicePilot } from './open-device-pilot';
import { RECOMMENDED_MINER_VERSION, Challenges, verifyHello, type Hello, type Tier } from './identity';
import { confirmedAttestationFailure, type Attestor, type AttestationFrame, type Verdict } from './attestation';
import { adoptPrimary, awaitingFirstHost, usableAsReference, minerRequest, chunkPositions, probeBody, realisticMaxTokens, scoreAny, nearPrimary, referenceCount, MAX_SEEDED_PER_GPU, gpuType, seededThresholds, MAX_SEEDED_PER_MODEL, type Fingerprint, type Position, type Score } from './verify';
import { readinessEvidence } from './reward-readiness';

/** One log line per model test, so a failed admission can be diagnosed from the gateway side. */
function logScore(when: string, hotkey: string, model: string, r: Score | { pass: false; reason: string }) {
  const n = (x: number | undefined) => x === undefined ? '-' : Number.isFinite(x) ? x.toFixed(3) : String(x);
  const sc = r as Partial<Score>;
  console.log(`miner verify ${when} hotkey=${hotkey} model=${model} pass=${r.pass} top1=${n(sc.top1)} overlap=${n(sc.overlap)} distance=${n(sc.distance)} compared=${sc.compared ?? '-'} reference=${sc.reference ?? '-'}${r.reason ? ' reason=' + r.reason : ''}`);
}

/** Anything that can carry text frames to one miner (a Bun ServerWebSocket in production). */
export interface Socket { send(data: string): unknown; close(code?: number, reason?: string): unknown }

/** Share of a model's traffic each available miner gets at minimum, whatever its declared capacity. */
export const MIN_SHARE = 0.03;
/** Prefix-cache affinity: how long a conversation sticks to its miner, and how many conversations are tracked. */
export const AFFINITY_TTL_MS = 15 * 60_000, AFFINITY_MAX = 100_000;
/** TTFT routing: smoothing weight of each new sample, how long a measurement counts, and the share of
 *  ttft-mode requests that use the normal pick so every miner keeps being measured. */
export const TTFT_ALPHA = 0.2, TTFT_TTL_MS = 30 * 60_000, TTFT_EXPLORE = 0.1;
export type CheckKind = 'liveness' | 'admission' | 'verify' | 'attest' | 'spot' | 'verifier';
export interface Events {
  check(hotkey: string, kind: CheckKind, ok: boolean, model?: string, detail?: string): void | Promise<void>;
}
export interface HubOptions {
  launchOpen?: (model:string)=>boolean;
  deepSeekReady?: (hotkey:string, devices:number)=>boolean;
  attestor: Attestor | null;              // null only when TEE is off (development)
  fingerprints: Map<string, Fingerprint>;
  isRegistered: (hotkey: string) => boolean | {owner: string} | Promise<boolean | {owner: string}>;
  events: Events;
  deviceClaim?: (device: string, model: string, hotkey: string, expires: Date) => Promise<boolean>;
  enforceDeviceClaim?: boolean;
  openDevicePilot?: OpenDevicePilot;
  gpuWorkPilot?: Pick<GpuWorkPilot, 'model' | 'start' | 'interrupt' | 'receive'>;
  attestationTtlMs: number;
  /** Accept miners without a TEE ('open' tier). Private-only requests remain excluded. */
  openTier?: boolean;
  qualificationPick?: (model:string,healthy:[string,number][],zdr:boolean,ticket?:RecoveryTicket)=>string|undefined;
  paidRoster?: () => {members: readonly RoutedMember[]} | undefined;
  fairRouting?: () => {perModel:ReadonlyMap<string,ReadonlyMap<string,number>>} | undefined;
  /** Tests only: allow verifiers on the same IP as the miner they check (everything is localhost). */
  allowSameIpPeers?: boolean;
  requestTimeoutMs?: number;
  /** A failed re-check is retried with the model idle (no new traffic routed to it) for up to this
   *  long, because batching shifts NVFP4 numerics enough to fail an honest miner under load. */
  recheckIdleWaitMs?: number;
  /** Tests only: the random source for picking among miners. */
  random?: () => number;
  /** Store a reference for a GPU class (first come). Resolves false if one already exists. */
  /** Resolves to the stored name (true: as given), or false when not stored. */
  seedReference?: (model: string, hardware: string, hotkey: string, fp: Fingerprint) => Promise<boolean | string>;
  now?: () => number;
}

type Frame = Record<string, any>;
const LIVENESS_PROMPTS = ['What is the capital of Portugal?', 'Write a haiku about rain.', 'Give me three tips for better sleep.',
  'Explain what an API is in one paragraph.', 'Translate "good morning" into Spanish and French.', 'What is 17 times 23?'];
export const PRIVATE: ReadonlySet<Tier> = new Set(['private']);
export const OPEN: ReadonlySet<Tier> = new Set(['open']);
export const ALL: ReadonlySet<Tier> = new Set(['private', 'open']);
export type FreeEligibility = (hotkey: string, model: string) => boolean | undefined;
type DispatchPriority = { free: FreeEligibility } | "paid";
interface DispatchTiming { evidence?: RetryEvidence; recovery?: RecoveryTicket; promptTokens: number; first: () => void; draining: () => boolean; firstTokens?: (chunk: unknown) => number; delivered?: () => number; passiveTokens?: () => number | null }
interface Stream {
  socket: Socket;
  rejection?: Detail;
  paidSession?: Session;
  paidSlot?: ReturnType<Session['models']['get']>;
  unpaid?: { session: Session; until: number };
  generated?: (chunk: unknown) => void;
  hotkey: string; chunks: unknown[]; done: boolean; error?: string;
  wake?: () => void; idle?: ReturnType<typeof setTimeout>;
  /** Bytes queued and not yet read, bytes and chunks received in total, and the most chunks allowed. */
  queued: number; bytes: number; count: number; maxChunks: number; sizes: number[];
}

/** Largest frame a miner may send. A streamed chunk is one or a few tokens; 256 KB is generous. */
export const MAX_FRAME = 256 * 1024;
/** Per stream: unread bytes (a slow customer), total bytes, and an absolute deadline. */
const MAX_QUEUED = 4 * 1024 * 1024, MAX_STREAM_BYTES = 32 * 1024 * 1024, STREAM_DEADLINE_MS = 30 * 60_000;
import {grids,challenges,prepareImages,hasImages,visionFailure} from './vision';
interface Session {
  socket: Socket; nonce: string; state: 'challenged' | 'attesting' | 'verifying' | 'launch' | 'pilot' | 'serving' | 'closed';
  ip: string; tier: Tier; owner?: string;
  draining?: boolean; ordinaryStarts?: number;
  essayAudit?: { controller: AbortController; pauseRouting: boolean };
  spotReplay?: AbortController;
  visionProbe?: AbortSignal;
  spotEviction?: true;
  observers?: Set<{meter: PassivePair; active: () => number; stop: (reason:string)=>void; signal: AbortSignal}>;
  nextStreamHold?: number;
  hello?: Hello; attestedAt?: number; verdict?: Verdict; servingSince?: number;
  models: Map<string, { visionUntil?:number; nextVision?:number; yieldVision?:()=>void;
    visionControlSent?:boolean; max: number; active: number; verified: boolean; freeWork?: Set<() => void>; holding?: boolean; starts?: number; customerStarts?: number }>;
}

/**
 * Miner sessions. A miner dials in, answers a challenge with an sr25519-signed hello, proves
 * its TEE and passes a token-spread test for normal traffic. Provisional open sessions
 * remain separate and can only serve eligible launch traffic.
 */
/** The model server's HTTP status when a miner rejected a request as malformed (400, 413 or 422), else undefined. */
export function clientRejection(error: unknown): string | undefined {
  const m = /^miner_error:upstream_(400|413|422)(?::context_length)?$/.exec(error instanceof Error ? error.message : String(error ?? ''));
  return m?.[1];
}

export class Hub {
  private readonly admissions = new AdmissionComparison();
  private challenges = new Challenges();
  private sessions = new Map<Socket, Session>();
  private byHotkey = new Map<string, Session>();
  private streams = new Map<string, Stream>();
  private activeStreamHold?: AbortController;
  private seq = 0;
  private now: () => number;
  constructor(private o: HubOptions) { this.now = o.now ?? Date.now; }

  open(socket: Socket, ip = '') {
    const nonce = this.challenges.issue();
    this.sessions.set(socket, { socket, nonce, state: 'challenged', ip, tier: 'private', models: new Map() });
    const features = ['drain', 'serving_probe_v1'];
    if (this.o.deepSeekReady) features.push('ds1214_devices_v1');
    if (this.o.gpuWorkPilot) features.push('gpu_work_v1');
    socket.send(JSON.stringify({ type: 'challenge', nonce, tee: this.o.attestor !== null, open_tier: !!this.o.openTier, protocol: 'kitani-subnet/v1', features, recommended_version: RECOMMENDED_MINER_VERSION }));
  }

  close(socket: Socket) {
    const s = this.sessions.get(socket);
    if (!s) return;
    for (const watch of s.observers ?? []) watch.stop('session_changed');
    s.essayAudit?.controller.abort('session_changed');
    s.spotReplay?.abort('session_changed');
    this.o.gpuWorkPilot?.interrupt(socket);
    s.state = 'closed';
    this.sessions.delete(socket);
    if (s.hello && this.byHotkey.get(s.hello.hotkey) === s) {
      this.admissions.forget(s.hello.hotkey);
      this.byHotkey.delete(s.hello.hotkey);
    }
    for (const st of this.streams.values()) if (st.socket === socket && !st.done) {
      st.done = true; st.error = 'miner_disconnected'; st.wake?.();
    }
  }

  async message(socket: Socket, raw: string) {
    const s = this.sessions.get(socket);
    if (!s || raw.length > MAX_FRAME) return this.deny(socket, 'frame_too_large');
    let f: Frame;
    try { f = JSON.parse(raw); } catch { return this.deny(socket, 'bad_frame'); }
    if (!f || typeof f !== 'object') return this.deny(socket, 'bad_frame');
    if (this.o.gpuWorkPilot?.receive(socket, f)) return;
    switch (f.type) {
      case 'hello': return this.hello(s, f as Hello);
      case 'attestation': return this.attestation(s, f as AttestationFrame);
      case 'chunk': case 'done': case 'error': return this.streamFrame(s, f, raw.length);
      case 'drain':
        if (s.state === 'serving' || s.state === 'launch' || s.state === 'pilot') {
          for (const watch of s.observers ?? []) watch.stop('miner_draining');
          s.essayAudit?.controller.abort('miner_draining');
          s.spotReplay?.abort('miner_draining');
          this.o.gpuWorkPilot?.interrupt(socket);
          s.draining = true;
          this.reportDrain(s);
        }
        return;
      case 'open_gpu_evidence':
        await this.o.openDevicePilot?.observe(socket, f.evidence, () => s.state === 'serving' && s.tier === 'open')
          .catch(() => console.warn('Open GPU pilot observation unavailable'));
        return;
      case 'pong': return;
      default: return this.deny(socket, 'unknown_frame');
    }
  }

  private deny(socket: Socket, reason: string) {
    const s = this.sessions.get(socket);
    if (reason !== 'gateway_restarting')
      console.log(`miner deny hotkey=${s?.hello?.hotkey ?? '-'} tier=${s?.tier ?? '-'} state=${s?.state ?? '-'} reason=${reason}`);
    try { socket.send(JSON.stringify({ type: 'deny', reason })); } catch {}
    try { socket.close(4003, reason); } catch {}
    this.close(socket);
  }

  private async hello(s: Session, hello: Hello) {
    if (s.state !== 'challenged') return this.deny(s.socket, 'unexpected_hello');
    // Consume first: a nonce never gets a second try, even after a bad signature.
    if (!this.challenges.consume(s.nonce)) return this.deny(s.socket, 'challenge_expired');
    if (!(await verifyHello(s.nonce, hello))) return this.deny(s.socket, 'bad_signature');
    const registration = await this.o.isRegistered(hello.hotkey);
    if (!registration) return this.deny(s.socket, 'not_registered');
    if (typeof registration === 'object') s.owner = registration.owner;
    if (isBlockedMiner(hello.hotkey, s.owner)) return this.deny(s.socket, 'miner_blocked');
    s.tier = hello.tier ?? 'private';
    if (s.tier === 'open' && !this.o.openTier) return this.deny(s.socket, 'open_tier_disabled');
    const only = hello.models.length === 1 ? hello.models[0] : undefined;
    const ds = hello.models.find(m=>m.id===DS1214);
    const automatic = only?.id===DS1214 && s.tier==='open';
    if (ds && (hello.models.filter(m=>m.id===DS1214).length!==1 || !operatorAllowed(hello.hotkey) || !ds.max_model_len || ds.max_model_len>1048576 ||
        (!automatic && (!this.o.fingerprints.has(DS1214) || !this.dsReady(hello)))))
      return this.deny(s.socket,'deepseek1214_requires_verified_4_or_8_gpu_pilot');
    const launch = automatic || (only && s.tier==='open' && this.o.launchOpen?.(only.id) && !this.o.fingerprints.has(only.id));
    s.hello = hello;
    for (const m of hello.models) s.models.set(m.id, { max: m.max_concurrency, active: 0, verified: false });
    const previous = this.byHotkey.get(hello.hotkey);
    if (launch && previous && previous.state !== 'launch' && previous.state !== 'pilot' && !(automatic && previous.models.has(DS1214))) {
      s.hello = undefined;
      return this.deny(s.socket,'verified_session_active');
    }
    if (previous && previous !== s) this.deny(previous.socket, 'replaced');
    this.byHotkey.set(hello.hotkey, s);
    if (launch && only) {
      s.state = 'launch';
      s.socket.send(JSON.stringify({type:'admit', models:[only.id], provisional:true,
        results:{[only.id]:{pass:false,reason:automatic?'awaiting_ssh':'launch_unverified'}}}));
      return;
    }
    if (this.o.attestor && s.tier === 'private') { s.state = 'attesting'; s.socket.send(JSON.stringify({ type: 'attest', nonce: s.nonce })); }
    else await this.verifyModels(s);
  }

  private async attestation(s: Session, frame: AttestationFrame) {
    if (s.state !== 'attesting' || !s.hello || !this.o.attestor) return this.deny(s.socket, 'unexpected_attestation');
    const verdict = await this.o.attestor.verify(s.nonce, s.hello.session_key, frame);
    if (verdict.ok || confirmedAttestationFailure(verdict))
      await this.o.events.check(s.hello.hotkey, 'attest', verdict.ok, undefined, verdict.reason);
    if (!verdict.ok) return this.deny(s.socket, 'attestation_failed:' + (verdict.reason ?? 'rejected'));
    s.verdict = verdict; s.attestedAt = this.now();
    await this.verifyModels(s);
  }

  /** Token-spread test for every model the miner offers. Models without a fingerprint are refused. */
  private async verifyModels(s: Session) {
    s.state = 'verifying';
    const results: Record<string, Score | { pass: false; reason: string }> = {};
    for (const [model, slot] of s.models) {
      const fp = this.o.fingerprints.get(model);
      if (!fp) { results[model] = { pass: false, reason: 'unknown_model' }; logScore('admission', s.hello!.hotkey, model, results[model]); continue; }
      let score = await this.verify(s, fp);
      if (model !== DS1214 && !score.pass && score.observed) score = awaitingFirstHost(fp) ? await this.adoptFirstHost(s, model, fp, score) : await this.seed(s, model, fp, score);
      delete score.observed; delete (score as { reasoned?: boolean }).reasoned;
      results[model] = score;
      slot.verified = score.pass;
      if (slot.verified && s.verdict?.device && s.attestedAt && this.o.deviceClaim) {
        try {
          const claimed = await this.o.deviceClaim(s.verdict.device, model, s.hello!.hotkey,
            new Date(s.attestedAt + this.o.attestationTtlMs));
          if (!claimed) {
            console.info(JSON.stringify({event: 'duplicate_device_model', hotkey: s.hello!.hotkey, model}));
            if (this.o.enforceDeviceClaim) slot.verified = false;
          }
        } catch {
          console.warn('Device claim store unavailable');
          if (this.o.enforceDeviceClaim) slot.verified = false;
        }
        if (!slot.verified) results[model] = {pass: false, reason: 'device_claim_unavailable'};
      }
      await this.o.events.check(s.hello!.hotkey, 'admission', score.pass, model, score.reason);
      logScore('admission', `${s.hello!.hotkey} gpu=${s.hello!.gpu_class ?? '-'}`, model, score);
    }
    if ((s.state as Session['state']) === 'closed') return;  // socket may close during probes
    if (s.models.size===1 && s.models.has(DS1214) && s.tier==='open' && !this.dsReady(s.hello!)) {
      s.models.get(DS1214)!.verified=false;
      s.state='launch';
      return;
    }
    const admitted = [...s.models].filter(([, m]) => m.verified).map(([id]) => id);
    if (!admitted.length) return this.deny(s.socket, 'no_verified_models');
    s.state = 'serving'; s.servingSince = this.now();
    s.socket.send(JSON.stringify({ type: 'admit', models: admitted, results }));
    this.challengeOpenDevice(s, admitted);
  }

  private challengeOpenDevice(s: Session, models: string[]) {
    if (s.tier !== 'open' || models.length !== 1 || !s.hello?.open_gpu_pilot) return;
    const model = models[0], hotkey = s.hello.hotkey;
    const live = () => this.byHotkey.get(hotkey) === s && s.state === 'serving' &&
      !s.draining && s.models.get(model)?.verified === true;
    void this.o.openDevicePilot?.challenge(s.socket, hotkey, model, live)
      .catch(() => console.warn('Open GPU pilot challenge unavailable'));
  }

  /** A model shipped without a reference: the first miner whose probe answers are complete logprob streams
   *  without reasoning becomes the primary reference, with the looser seeded limits. Others then match it,
   *  or seed their own GPU type within SEED_BOUNDS of it. */
  private adopting = new Set<string>();
  private async adoptFirstHost(s: Session, model: string, fp: Fingerprint, score: Score & { observed?: Map<string, Position[]>; reasoned?: boolean }) {
    const gpu = s.hello?.gpu_class ? gpuType(s.hello.gpu_class) : undefined, observed = score.observed!;
    if (!gpu || !this.o.seedReference || this.adopting.has(model)) return score;
    if (score.reasoned || !usableAsReference(fp, observed)) return { ...score, reason: score.reasoned ? 'reasoning_on' : 'incomplete_logprobs' };
    this.adopting.add(model);
    try {
      const name = gpu.slice(0, 40);
      const ref: Fingerprint = { model, max_tokens: fp.max_tokens, thresholds: seededThresholds(fp.thresholds), hardware: name,
        probes: fp.probes.map(p => ({ id: p.id, messages: p.messages, positions: observed.get(p.id)!.slice(0, fp.max_tokens) })) };
      if (!awaitingFirstHost(fp)) return score;
      const stored = await this.o.seedReference(model, name, s.hello!.hotkey, ref);
      if (!stored) return score;
      if (typeof stored === 'string') ref.hardware = stored;
      adoptPrimary(fp, ref);
      console.log(`first-host reference model=${model} hardware=${name} hotkey=${s.hello!.hotkey}`);
      return { ...scoreAny(fp, observed), observed };
    } finally { this.adopting.delete(model); }
  }

  /** A miner whose answers are close to the primary reference but match no reference becomes a
   *  reference for its GPU type, up to MAX_SEEDED_PER_GPU per type (different driver/CUDA builds). */
  private async seed(s: Session, model: string, fp: Fingerprint, score: Score & { observed?: Map<string, Position[]> }) {
    const gpu = s.hello?.gpu_class ? gpuType(s.hello.gpu_class) : undefined, observed = score.observed!;
    const have = gpu ? referenceCount(fp, gpu) : 0;
    if (!gpu || !this.o.seedReference || have >= MAX_SEEDED_PER_GPU || (fp.variants?.length ?? 0) >= MAX_SEEDED_PER_MODEL
      || !nearPrimary(fp, observed)) return score;
    const name = have ? `${gpu.slice(0, 35)}ref${have + 1}` : gpu;
    const ref: Fingerprint = { model, max_tokens: fp.max_tokens, thresholds: seededThresholds(fp.thresholds), hardware: name,
      probes: fp.probes.map(p => ({ id: p.id, messages: p.messages, positions: observed.get(p.id)! })) };
    const stored = await this.o.seedReference(model, name, s.hello!.hotkey, ref);
    if (!stored) return score;
    if (typeof stored === 'string') ref.hardware = stored;
    (fp.variants ??= []).push(ref);
    console.log(`reference seeded model=${model} hardware=${name} hotkey=${s.hello!.hotkey}`);
    return { ...scoreAny(fp, observed), observed };
  }

  /** Probe one model. Probes go through the same serve path as customer traffic. */
  async verify(s: Session, fp: Fingerprint): Promise<Score & { observed?: Map<string, Position[]>; reasoned?: boolean }> {
    const observed = new Map<string, Position[]>();
    let reasoned = false;
    for (const probe of fp.probes) {
      const chunks: unknown[] = [], got: Position[] = [];
      // Positions are read once per chunk as they arrive (re-reading every chunk each time was quadratic).
      try { for await (const c of this.run(s, probeBody(fp, probe))) { chunks.push(c); got.push(...chunkPositions(c)); if (got.length >= fp.max_tokens) break; } }
      catch (e) { return { top1: 0, overlap: 0, distance: Infinity, compared: 0, pass: false, reason: 'probe_failed:' + (e as Error).message }; }
      observed.set(probe.id, got);
      if (chunks.some((c: any) => { const d = c?.choices?.[0]?.delta; return !!(d?.reasoning_content || d?.reasoning); })) reasoned = true;
    }
    const score: Score & { observed?: Map<string, Position[]>; reasoned?: boolean } = scoreAny(fp, observed);
    if (score.pass && s.state==='verifying' && s.tier==='open' && s.hello && this.byHotkey.get(s.hello.hotkey)===s) {
      try { this.admissions.observe(s.hello.hotkey,fp,observed); }
      catch { console.warn('admission_comparison_unavailable'); }
    }
    if (!score.pass) { score.observed = observed; if (reasoned) score.reasoned = true; }
    if (!score.pass && fp.probes.length) {
      // First tokens only (never the prompt): enough to tell GPU noise from a template or reasoning mismatch.
      const p = fp.probes[0], got = observed.get(p.id) ?? [];
      console.log(`miner verify tokens hotkey=${s.hello?.hotkey ?? '-'} model=${fp.model} expected=${JSON.stringify(p.positions.slice(0, 6).map(x => x.token))} got=${JSON.stringify(got.slice(0, 6).map(x => x.token))}`);
    }
    return score;
  }

  /** Re-verify a serving miner's models (called periodically). A failure under load is retried once
   *  with the model idle; only a failure on an idle miner removes the model. */
  async reverify(hotkey: string) {
    const s = this.byHotkey.get(hotkey);
    if (!s || s.state !== 'serving' || s.draining) return;
    for (const [model, slot] of s.models) {
      if (!slot.verified) continue;
      const fp = this.o.fingerprints.get(model)!;
      let score = await this.verify(s, fp);
      if (!score.pass && (s.state as Session['state']) === 'serving') {
        logScore('recheck-busy', hotkey, model, score);
        slot.holding = true;                       // stop routing new requests to this model
        try {
          const until = this.now() + (this.o.recheckIdleWaitMs ?? 120_000);
          while (slot.active > 0 && this.now() < until && (s.state as Session['state']) === 'serving') await Bun.sleep(250);
          if (s.draining || (s.state as Session['state']) !== 'serving') return;
          if (slot.active > 0) continue;
          const starts = slot.starts ?? 0;
          score = await this.verify(s, fp);
          // Spot checks can run during a hold. A completed fingerprint
          // uses exactly one stream per probe; extra starts invalidate an idle comparison.
          if (!score.pass && score.observed && (slot.starts ?? 0) - starts !== fp.probes.length) continue;
        } finally { slot.holding = false; }
      }
      // The session closed or was replaced during the probe: its failure is not a verdict on the miner.
      if (s.draining || this.byHotkey.get(hotkey) !== s || (s.state as Session['state']) !== 'serving') return;
      if (!score.pass) {
        slot.verified = false;
        logScore('recheck', hotkey, model, score);
        if (score.reason !== 'spread_mismatch' || !score.observed || !usableAsReference(fp, score.observed)) continue;
      }
      await this.o.events.check(hotkey, 'verify', score.pass, model, score.reason);
    }
    if (s.models.size===1 && s.models.has(DS1214) && s.tier==='open' && !this.dsReady(s.hello!)) {
      s.models.get(DS1214)!.verified=false;
      s.state='launch';
      return;
    }
    const admitted = [...s.models].filter(([, slot]) => slot.verified).map(([id]) => id);
    if (!admitted.length) this.deny(s.socket, 'verification_failed');

  }

  async refreshOpenDevice(hotkey: string) {
    const s = this.byHotkey.get(hotkey);
    if (!s || s.state !== 'serving' || s.draining || s.hello?.open_gpu_refresh !== true) return;
    this.challengeOpenDevice(s, [...s.models].filter(([,slot]) => slot.verified).map(([model]) => model));
  }

  /** Liveness: a tiny probe on one verified model. */
  async liveness(hotkey: string) {
    const s = this.byHotkey.get(hotkey);
    if (!s || s.state !== 'serving' || s.draining) return;
    // This flag is set only by the gateway, before any liveness request is sent.
    if ([...s.models.values()].some(slot => slot.holding)) return 'held' as const;
    const model = [...s.models].find(([, m]) => m.verified)?.[0];
    // Only defer before dispatch. A miner-supplied busy error is still a failed probe.
    // Match the exact slot object and session marked by a confirmed gateway write.
    const slot = model ? s.models.get(model) : undefined;
    if (slot && slot.max > 0 && slot.active === slot.max) {
      let paid = 0;
      for (const stream of this.streams.values()) {
        if (stream.paidSession === s && stream.paidSlot === slot && !stream.done) paid++;
      }
      if (paid === slot.active) return 'held' as const;
    }
    let ok = false;
    let firstMs: number | undefined;
    if (model) {
      const controller = new AbortController();
      // Repeated role/keepalive frames cannot extend the original probe timeout.
      const deadline = setTimeout(() => controller.abort(), this.o.requestTimeoutMs ?? 120_000);
      try {
        const prompt = LIVENESS_PROMPTS[Math.floor(Math.random() * LIVENESS_PROMPTS.length)];
        const body = minerRequest({ model, messages: [{ role: 'user', content: prompt }] }, realisticMaxTokens(1));
        const start = performance.now();
        for await (const chunk of this.run(s, body, controller.signal)) {
          // The legacy verdict needs one frame. The readiness reward requires generated output.
          ok = true;
          if (generatedDelta(chunk)) {
            firstMs = Math.round(performance.now() - start);
            break;
          }
        }
      } catch {
        // Preserve a legacy success if a frame arrived before the stream failed.
      } finally {
        clearTimeout(deadline);
      }
    }
    if (s.draining) return;
    // A live session can outlast a registration transfer. A lookup outage is missing evidence.
    let owner: string | undefined;
    let ownerChanged = false;
    if (s.owner) {
      try {
        const registered = await this.o.isRegistered(hotkey);
        if (typeof registered === 'object' && registered.owner) {
          ownerChanged = registered.owner !== s.owner;
          if (!ownerChanged) owner = s.owner;
        }
      } catch {
        // Registry availability is independent of the legacy liveness verdict.
      }
    }
    if (s.draining) return;
    await this.o.events.check(hotkey, 'liveness', ok, model, readinessEvidence(owner, firstMs, s.hello?.version, ownerChanged));
    return 'recorded' as const;
  }

  /** Attestation expires: the miner must reconnect and re-attest. */
  expire() {
    if (!this.o.attestor) return;
    for (const s of this.sessions.values())
      if (s.state === 'serving' && s.tier === 'private' && this.now() - (s.attestedAt ?? 0) > this.o.attestationTtlMs) this.deny(s.socket, 'attestation_expired');
  }

  visionReady(hotkey:string,model:string) {
    const s=this.byHotkey.get(hotkey), slot=s?.models.get(model);
    return s?.state==='serving' && !s.draining && !!slot?.verified &&
      !isBlockedMiner(hotkey,s.owner) && (slot.visionUntil??0)>this.now();
  }

  private visionActive=0;
  private visionAvailable(s:Session) {
    return s.state==='serving' && !s.draining && !s.spotReplay && !s.essayAudit &&
      ![...s.models.values()].some(m=>m.holding);
  }

  async probeVision(){
    if(this.visionActive>=2)return;
    // Oldest due first. Busy slots on this session are fine, but never queue
    // behind a full model, interrupt a spot replay, or overlap a held audit.
    const now=this.now();
    let due: {key:string; s:Session; model:string; at:number} | undefined;
    for(const [key,s] of this.byHotkey){
      if(s.visionProbe || !this.visionAvailable(s) || isBlockedMiner(key,s.owner))continue;
      for(const [model,slot] of s.models){
        const at=slot.nextVision ?? s.servingSince ?? 0;
        if(!slot.verified || !grids.has(model) || slot.active>=slot.max || at>now)continue;
        if(!due || at<due.at)due={key,s,model,at};
      }
    }
    if(!due)return;
    const {key,s,model}=due;
    const slot=s.models.get(model)!;
    const glm=model==='z-ai/glm-5.3-flash-uncensored';
    const signal=AbortSignal.timeout(glm?60000:25000);
    const current=()=>this.byHotkey.get(key)===s && s.models.get(model)===slot &&
      slot.verified && !signal.aborted && !isBlockedMiner(key,s.owner) && this.visionAvailable(s);
    const available=()=>current() && slot.active<slot.max;
    this.visionActive++;
    s.visionProbe=signal;
    let passed=0, reason='interrupted', detail:Detail|undefined;
    let synthetic: Frame | undefined, textControl: string | undefined;
    try{
      for(const challenge of challenges()){
        if(!available())return;
        // The pinned GLM template starts in <think> and treats "none" as max.
        const input={model,messages:challenge.messages,temperature:0,reasoning_effort:glm?'low':'none'};
        const patches=await prepareImages(input);
        if(!available())return;
        // Synthetic work uses a real, reclaimable slot. No customer routing,
        // accounting or qualification credit is attached to this stream.
        synthetic=minerRequest(input,glm?256:32);
        const chunks=await this.collectFrom(s,synthetic,Infinity,signal,{free:available});
        const failure=visionFailure(chunks,challenge.answer,patches);
        if(failure){reason=failure;return;}
        passed++;
      }
      if(passed===3 && current()){
        const finished=this.now();
        slot.visionUntil=finished+65*60_000;
        slot.nextVision=finished+45*60_000;
        reason='pass';
      }
    }catch(e){
      // Only gateway-side errors have these exact names. Wire errors always
      // carry the miner_error: prefix, even if a miner claims preemption.
      const message=e instanceof Error ? e.message : '';
      if(/^miner_error:upstream_400(:context_length)?$/.test(message)){
        reason='upstream_400';
        const report=(e as {rejection?: Detail}).rejection;
        detail=rejectionDetail(report?.reason,report?.parameter);
        // Remove the image from this synthetic request only. A text response
        // helps diagnose the rejection but is never evidence of vision support.
        slot.visionUntil=0;
        if(synthetic && !slot.visionControlSent && available() && this.spotIdle(s)){
          slot.visionControlSent=true;
          const messages=synthetic.messages.map((m:Frame)=>({...m,
            content:m.content.filter((part:Frame)=>part.type==='text')}));
          try{
            const chunks=await this.collectFrom(s,{...synthetic,messages},1,signal,{free:available});
            textControl=chunks.some(c=>chunkPositions(c).length>0)?'generated':'inconclusive';
          }catch(control){
            textControl=clientRejection(control)?'rejected':'inconclusive';
          }
        }
      }else if(/^miner_error:upstream_[45][0-9]{2}$/.test(message)){
        reason=message.slice('miner_error:'.length);
      }else if(!(e instanceof ApiError && e.status===429) &&
          !['free_preempted','miner_busy','free_capacity_unavailable','gateway_send'].includes(message)){
        reason='stream_failed';
      }
    }finally{
      if(signal.aborted && reason!=='upstream_400')reason='timeout';
      if(reason==='interrupted'){
        // A local interruption cannot create, refresh or extend a lease.
        slot.nextVision=this.now()+60_000;
      }else if(reason!=='pass'){
        slot.visionUntil=0;
        slot.nextVision=this.now()+15*60_000;
      }
      delete s.visionProbe;
      this.visionActive--;
      console.info(JSON.stringify({event:'vision_check',model,hotkey:key,passed,reason,detail,textControl}));
    }
  }
  hotkeys() { return [...this.byHotkey.values()].filter(s => s.state === 'serving').map(s => s.hello!.hotkey); }
  models(tiers: ReadonlySet<Tier> = ALL, allowed?: ReadonlySet<string>) {
    const out = new Set<string>();
    for (const s of this.byHotkey.values()) if (s.state === 'serving' && !s.draining && tiers.has(s.tier) && (!allowed || allowed.has(s.hello!.hotkey)))
      for (const [id, m] of s.models) if (m.verified && (id!==DS1214 || this.dsReady(s.hello!))) out.add(id);
    return [...out].sort();
  }

  /** Conversation key -> the miner that served it last, so follow-ups hit that miner's prefix cache. */
  private affinity = new Map<string, { hotkey: string; at: number }>();

  /** hotkey|model -> smoothed time to first token, scaled to a 1,000-token prompt so miners given long and
   *  short prompts compare fairly. Learned from live traffic; in memory only. */
  private routeHealth = new RouteHealth(() => this.now());
  private ttft = new Map<string, { ms: number; at: number }>();

  recordTtft(hotkey: string, model: string, ms: number, promptTokens: number) {
    if (!(ms >= 0)) return;
    const scaled = ms / (1 + Math.max(0, promptTokens - 1000) / 4000), k = hotkey + '|' + model, prev = this.ttft.get(k);
    const fresh = prev && this.now() - prev.at < TTFT_TTL_MS;
    this.ttft.set(k, { ms: fresh ? prev.ms + TTFT_ALPHA * (scaled - prev.ms) : scaled, at: this.now() });
  }

  /** Smoothed TTFT (ms, scaled to a 1,000-token prompt) while recent, else undefined. */
  ttftOf(hotkey: string, model: string) {
    const v = this.ttft.get(hotkey + '|' + model);
    return v && this.now() - v.at < TTFT_TTL_MS ? v.ms : undefined;
  }

  contextLimit(hotkey: string, model: string) {
    const hello = this.byHotkey.get(hotkey)?.hello;
    const reported = hello?.models.find(m => m.id === model)?.max_model_len;
    if (reported !== undefined) return reported;
    // Older clients omit the engine limit. Use the observed deployment cap for Qwen 3.8 on 5090s.
    if (model === 'qwen/qwen3.8-27b-uncensored' && hello?.gpu_class && gpuType(hello.gpu_class) === 'rtx5090') return 37_632;
    return Infinity;
  }

  contextFits(model: string, tokens: number, tiers: ReadonlySet<Tier>, allowed?: ReadonlySet<string>, exclude?: ReadonlySet<string>) {
    const candidates = [...this.byHotkey.values()].filter(s => s.state === 'serving' && !s.draining && s.models.get(model)?.verified &&
      tiers.has(s.tier) && (!allowed || allowed.has(s.hello!.hotkey)) && !exclude?.has(s.hello!.hotkey) && !isBlockedMiner(s.hello!.hotkey,s.owner));
    return candidates.length === 0 || candidates.some(s => this.contextLimit(s.hello!.hotkey, model) >= tokens);
  }

  pick(model: string, tiers: ReadonlySet<Tier> = PRIVATE, exclude?: ReadonlySet<string>, allowed?: ReadonlySet<string>, key?: string, fastest = false, onEligible?: (hotkey:string)=>void, priority?: DispatchPriority, contextTokens = 0, ticket?:RecoveryTicket): string | null {
    const costs = new Map<string,number>();
    const healthy: [string, number][] = [], degraded: [string, number][] = [];
    let audit: AbortController | undefined;
    const interruptible: string[] = [];
    for (const s of this.byHotkey.values()) {
      const m = s.models.get(model);
      if (s.state !== 'serving' || s.draining || !m?.verified || m.holding || !tiers.has(s.tier) || exclude?.has(s.hello!.hotkey) || (allowed && !allowed.has(s.hello!.hotkey))) continue;
      if (model === DS1214 && !this.dsReady(s.hello!)) continue;
      if (isBlockedMiner(s.hello!.hotkey, s.owner) || this.contextLimit(s.hello!.hotkey, model) < contextTokens) continue;
      if (priority && priority !== 'paid') {
        const tested = priority.free(s.hello!.hotkey, model);
        if (s.essayAudit || tested === false || (tested === undefined && m.max-m.active < Math.ceil(m.max/2))) continue;
      } else if (priority === 'paid' && m.max === m.active && m.freeWork?.size && !s.essayAudit) {
        interruptible.push(s.hello!.hotkey);
      }
      if (m.max > m.active) {
        if (s.essayAudit?.pauseRouting) { audit = s.essayAudit.controller; continue; }
        const quality = this.routeHealth.summary(s.hello!.hotkey + '|' + model);
        if (quality.service_ms !== null) costs.set(s.hello!.hotkey, quality.service_ms);
        const pool = quality.deprioritized ? degraded : healthy;
        pool.push([s.hello!.hotkey, m.max - m.active]); }
    }
    const previous=key?this.affinity.get(key):undefined;
    if(priority === 'paid' && !fastest && !(previous && this.now()-previous.at<AFFINITY_TTL_MS)) {
      const trial=this.o.qualificationPick?.(model,healthy,!!allowed,ticket);
      if(trial && healthy.some(([h])=>h===trial)) {
        onEligible?.(trial);
        return key?this.remember(key,trial):trial;
      }
    }
    const plan = this.o.paidRoster?.();
    const active = (h:string) => [...(this.byHotkey.get(h)?.models.values()??[])].reduce((n,m)=>n+m.active,0);
    const owner = (h:string) => this.sessionOwner(h);
    const free = rosterPreference(healthy.length ? healthy : degraded, plan, model, active, owner, allowed);
    if (!free.length && interruptible.length) {
      // Preemption replaces one free job. It cannot bypass a seat or borrow another model's slots.
      const replacement = rosterPreference(interruptible.map(h=>[h,1]), plan, model, h=>active(h)-1, owner, allowed);
      if (replacement.length) return replacement[0]![0];
    }
    if (!free.length && audit && (!priority || priority === 'paid')) {
      // The two reserved sessions may include the last free route for this customer's tier or ZDR policy.
      audit.abort('customer_needs_route');
      return this.pick(model, tiers, exclude, allowed, key, fastest, onEligible, priority, contextTokens,ticket);
    }
    for (const [hotkey] of free) onEligible?.(hotkey);
    if (key) {
      // Same conversation, same miner, while it is eligible and has a free slot; otherwise re-pick below.
      const hit = this.affinity.get(key);
      if (hit && this.now() - hit.at < AFFINITY_TTL_MS && free.some(([h]) => h === hit.hotkey)) return this.remember(key, hit.hotkey);
    }
    let r = (this.o.random ?? Math.random)();
    if (fastest && r >= TTFT_EXPLORE) {
      // Lowest measured TTFT among free miners. A small share still goes to the normal pick below, so
      // miners without a measurement (or that got faster) are measured.
      let best: string | null = null, bestMs = Infinity;
      for (const [hotkey] of free) { const ms = this.ttftOf(hotkey, model); if (ms !== undefined && ms < bestMs) { best = hotkey; bestMs = ms; } }
      if (best) return key ? this.remember(key, best) : best;
    }
    r = fastest ? (this.o.random ?? Math.random)() : r;
    const profile=this.o.fairRouting?.()?.perModel.get(model);
    if (profile) {
      const admitted=[...this.byHotkey.values()].filter(s=>s.tier==='open' && s.state==='serving' && !s.draining && s.models.get(model)?.verified);
      // Do not attach yesterday's comparison to a different roster, or change
      // the relative priority of private and open sessions in a mixed-tier pick.
      if (admitted.length===profile.size && admitted.every(s=>profile.has(s.hello!.hotkey)) &&
          free.every(([h])=>this.byHotkey.get(h)?.tier==='open')) {
        const sum=free.reduce((n,[h])=>n+profile.get(h)!,0);
        let draw=r*sum;
        for (const [i,[h]] of free.entries()) {
          draw-=profile.get(h)!;
          if (draw<0 || i===free.length-1) return key ? this.remember(key,h) : h;
        }
      }
    }
    // No matched capacity profile. Draw directly from eligible hotkeys using free slots
    // and recent service time. Wallet ownership plays no part in customer routing.
    const reference = median(free.flatMap(([hotkey]) => {
      const cost = costs.get(hotkey);
      return cost === undefined ? [] : [cost];
    }));
    let total = 0;
    for (const slot of free) {
      const cost = costs.get(slot[0]);
      if (reference !== null && cost) slot[1] *= Math.max(0.5, Math.min(2, reference / cost));
      total += slot[1];
    }
    const floor = Math.min(MIN_SHARE, 0.2 / free.length);
    for (const [i, [hotkey, weight]] of free.entries()) {
      r -= floor + (1 - floor * free.length) * weight / total;
      if (r < 0 || i === free.length - 1) return key ? this.remember(key, hotkey) : hotkey;
    }
    return null;
  }

  private remember(key: string, hotkey: string) {
    this.affinity.delete(key); this.affinity.set(key, { hotkey, at: this.now() });   // re-insert: Map order is LRU
    if (this.affinity.size > AFFINITY_MAX) this.affinity.delete(this.affinity.keys().next().value!);
    return hotkey;
  }

  stats() {
    const out = { private: 0, open: 0, streams: this.streams.size, pending: 0 };
    for (const s of this.byHotkey.values()) { if (s.state === 'serving') out[s.tier]++; else out.pending++; }
    return out;
  }

  /** Shutdown: tell every miner to reconnect (to another gateway instance) and close. */
  drain() { for (const s of [...this.sessions.values()]) this.deny(s.socket, 'gateway_restarting'); }

  /** Stop sending a miner traffic for a model it cheated on; with nothing left it is disconnected and
   *  must pass the token-spread test again to come back (the failed check already zeroes this epoch). */
  penalize(hotkey: string, model: string, reason: string) {
    const s = this.byHotkey.get(hotkey), slot = s?.models.get(model);
    if (!s || !slot) return;
    slot.verified = false;
    if (![...s.models.values()].some(m => m.verified)) {
      // Only a gateway decision can set this, before even a synchronous close.
      // A miner's error frame or WebSocket close reason cannot claim it.
      if (reason === 'spot_check_failed') s.spotEviction = true;
      this.deny(s.socket, reason);
    }
  }

  /** Public view of connected miners for the leaderboard: no IPs, no internal state. */
  auditPeer(hotkey: string) {
    const session = this.byHotkey.get(hotkey);
    return session?.state === "serving" && session.ip !== "unknown" ? session.ip : null;
  }

  /** Pause new assignments to these two authenticated sessions until the audit signal ends. */
  reserveEssayPair(keys: [string, string], model: string, audit: AbortController, origin: 'operator' | 'confirmed_short_checks' = 'operator') {
    const sessions: Session[] = [];
    if (keys[0] === keys[1] || audit.signal.aborted) return 'invalid_audit_pair';
    for (const key of keys) {
      const s = this.byHotkey.get(key);
      if (s?.state !== 'serving' || s.draining) return 'offline_or_draining';
      if (origin === 'operator' && (!s.ip || s.ip === 'unknown' || (sessions.length && s.ip !== sessions[0].ip))) return 'offline_or_peer_group_changed';
      if (s.tier !== 'open' || s.hello?.serving_probe_v1 !== true) return 'preemptible_probe_unavailable';
      const slot = s.models.get(model);
      if (!slot?.verified || slot.max < 2) return 'model_or_capacity_ineligible';
      if (s.essayAudit || [...s.models.values()].some(m => m.holding)) return 'routes_busy';
      sessions.push(s);
    }
    const pauseRouting = sessions.some(s => Bun.semver.satisfies(s.hello!.version, '<' + CAPACITY_PILOT_VERSION));
    const idle = () => sessions.every(s => [...s.models.values()].every(m => !m.active && !m.holding));
    if (!pauseRouting && !idle()) return 'routes_busy';
    for (const s of sessions) s.essayAudit = {controller:audit, pauseRouting};
    audit.signal.addEventListener('abort', () => {
      for (const s of sessions) if (s.essayAudit?.controller === audit) delete s.essayAudit;
    }, {once:true});
    return idle;
  }

  async observeStreamPair(keys: [string,string], model: string, signal?: AbortSignal) {
    const [target,peer]=keys;
    const result=(status:string,reading?:PassivePair['reading'])=>({profile:'live-stream',target,peer,model,status,
      observed_at:new Date().toISOString(),...(reading ?? {})});
    const a=this.byHotkey.get(target), b=this.byHotkey.get(peer);
    if (!a || !b || a===b || !a.ip || a.ip==='unknown' || a.ip!==b.ip) return result('offline_or_peer_group_changed');
    const pair=[a,b];
    if (pair.some(s=>s.state!=='serving' || s.tier!=='open' || s.draining || !s.models.get(model)?.verified))
      return result('model_or_route_ineligible');
    if (pair.some(s=>s.essayAudit || (s.observers?.size ?? 0)>=80)) return result('routes_busy');
    if (signal?.aborted) return result('operator_cancelled');
    const controller=new AbortController();
    const stop=(reason:string)=>controller.abort(reason);
    const cancel=()=>stop('operator_cancelled');
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    const meter=new PassivePair(target,model,()=>{
      if (this.activeStreamHold || pair.some(s=>s.essayAudit || (s.nextStreamHold ?? 0)>this.now())) return false;
      this.activeStreamHold=controller;
      for (const s of pair) {
        for (const watch of s.observers ?? []) if (watch.meter!==meter) watch.meter.release();
        s.essayAudit=lease;
      }
      holdTimer=setTimeout(()=>stop('hold_deadline'),10_000);
      return true;
    },stop);
    const active=()=>{
      let n=0;
      for (const s of pair) for (const m of s.models.values()) {
        if (m.holding) return Infinity;
        n+=m.active;
      }
      return n;
    };
    const lease={controller,pauseRouting:true};
    const watch={meter,active,stop,signal:controller.signal};
    const wait=setTimeout(()=>stop('no_complete_overlap'),55_000);
    return new Promise<ReturnType<typeof result>>(resolve=>{
      controller.signal.addEventListener('abort',()=>{
        for (const s of pair) {
          if (s.essayAudit===lease) { delete s.essayAudit; s.nextStreamHold=this.now()+30_000; }
          s.observers?.delete(watch);
          if (!s.observers?.size) delete s.observers;
        }
        if (this.activeStreamHold===controller) this.activeStreamHold=undefined;
        clearTimeout(wait); clearTimeout(holdTimer);
        signal?.removeEventListener('abort',cancel);
        meter.release();
        resolve(Object.assign(result(controller.signal.reason,meter.reading), {eligible_target_starts:meter.eligibleTargetStarts,
          eligible_peer_starts:meter.eligiblePeerStarts,held_pair:meter.held}));
      },{once:true});
      for (const s of pair) (s.observers ??= new Set()).add(watch);
      signal?.addEventListener('abort',cancel,{once:true});
    });
  }

  qualificationQuality(hotkey:string,model:string) {
    return this.routeHealth.qualification(hotkey+'|'+model);
  }

  supportState(hotkey: string) {
    const s=this.byHotkey.get(hotkey);
    if (!s) return null;
    return {version:s.hello?.version,serving:s.state==='serving',draining:!!s.draining,tier:s.tier,tee:this.teeVerified(hotkey),
      supportsGpuWork:s.hello?.gpu_work_v1 === true, supportsServingProbe:s.hello?.serving_probe_v1 === true,
      models:[...s.models].map(([id,m])=>({id,verified:m.verified,holding:!!m.holding,max:m.max,active:m.active,customerStarts:m.customerStarts??0,recent_dispatch:this.routeHealth.summary(hotkey+"|"+id),qualification_dispatch:this.routeHealth.qualification(hotkey+"|"+id),effective_context:Number.isFinite(this.contextLimit(hotkey,id))?this.contextLimit(hotkey,id):null,normalized_ttft_ms:this.ttftOf(hotkey,id)??null}))};
  }

  sampleGpuWork() {
    const pilot = this.o.gpuWorkPilot;
    if (!pilot) return;
    const fleet = pilot.model === '*';
    // Gateway state only. A self-reported busy response is never an exemption.
    const busy = new Set<Session>();
    const unpaid = new Set<Session>(), now = this.now();
    for (const st of this.streams.values()) {
      if (st.done) continue;
      if (st.paidSession) busy.add(st.paidSession);
      if (st.unpaid && now < st.unpaid.until) unpaid.add(st.unpaid.session);
    }
    const candidates = [...this.byHotkey.values()].filter(s => s.state === 'serving' && !s.draining &&
      (fleet ? [...s.models.values()].some(m => m.verified) :
        s.tier === 'open' && !s.essayAudit && supportsCapacityPilot(s.hello?.version) && s.models.get(pilot.model)?.verified))
      .map(s => ({hotkey: s.hello!.hotkey, socket: s.socket, supportsWork: s.hello!.gpu_work_v1 === true,
        declaredDevices: s.hello!.gpu_work_devices, paidBusy: busy.has(s),
        unpaidBusy: !busy.has(s) && unpaid.has(s), idle: !s.essayAudit && [...s.models.values()].every(slot => !slot.holding && !slot.active)}));
    if (fleet) console.info(JSON.stringify({event: 'reward_capacity_roster', eligible: candidates.length,
      native: candidates.filter(c => c.supportsWork).length, idle_native: candidates.filter(c => c.supportsWork && c.idle).length}));
    pilot.start(candidates);
  }

  /** Snapshot for one private capacity comparison. Also detects work which starts and finishes between phases. */
  capacityObservation(hotkey: string) {
    const session = this.byHotkey.get(hotkey);
    if (!session) return;
    const starts = session.ordinaryStarts;
    return {
      owner: session.owner ?? null,
      reportedGpu: session.hello?.gpu_class || null,
      uninterrupted: () => this.byHotkey.get(hotkey) === session && !session.draining &&
        session.state === 'serving' && starts === session.ordinaryStarts,
    };
  }

  idleCapacitySlots(): CapacitySlot[] {
    const slots: CapacitySlot[] = [];
    for (const s of this.byHotkey.values()) {
      if (s.tier !== 'open' || s.state !== 'serving' || s.draining || s.essayAudit || !supportsCapacityPilot(s.hello?.version) ||
          [...s.models.values()].some(slot => slot.holding || slot.active > 0)) continue;
      for (const [model, slot] of s.models) {
        if (slot.verified && slot.max >= 2)
          slots.push({peer:s.ip, owner:s.owner, model, hotkey:s.hello.hotkey, gpu:s.hello.gpu_class, slots:slot.max});
      }
    }
    return slots;
  }

  miners() {
    return [...this.byHotkey.values()].filter(s => s.state === 'serving').map(s => ({
      hotkey: s.hello!.hotkey, version: /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(s.hello!.version) ? s.hello!.version : null, draining: !!s.draining, tier: s.tier, since: s.servingSince ?? null,
      models: [...s.models].filter(([id, m]) => m.verified && (id !== DS1214 || this.dsReady(s.hello!))).map(([id]) => id).sort(),
      gpu: s.hello!.gpu_class ? gpuType(s.hello!.gpu_class) : null,
      dispatch_qualification: Object.fromEntries([...s.models].filter(([, m]) => m.verified).map(([id]) => {
        const {attempts, failed, failure_rate, deprioritized} = this.routeHealth.qualification(s.hello!.hotkey+'|'+id);
        const limit = this.contextLimit(s.hello!.hotkey,id);
        return [id,{attempts, failed, failure_rate, deprioritized, rule:dispatchRule(attempts),
          upstream_400:this.routeHealth.rejectionCounts(s.hello!.hotkey+'|'+id),
          failure_reasons:this.routeHealth.failureReasons(s.hello!.hotkey+'|'+id), effective_context:Number.isFinite(limit)?limit:null}];
      })),
      slots: Object.fromEntries([...s.models].filter(([, m]) => m.verified).map(([id, m]) => [id, { max: m.max, active: m.active }])) }));
  }

  /** An open-tier operator approval never sets or substitutes an attestation verdict. */
  teeVerified(hotkey: string): boolean {
    const s=this.byHotkey.get(hotkey);
    return !!(s && s.state==='serving' && s.tier==='private' && s.verdict?.ok &&
      s.attestedAt!==undefined && this.now()-s.attestedAt < this.o.attestationTtlMs);
  }

  tierOf(hotkey: string): Tier | undefined { return this.byHotkey.get(hotkey)?.tier; }

  // A reconnect on the same address still invalidates in-flight verification evidence.
  bindSpotSessions(keys:string[]) {
    const sessions=keys.map(key=>this.byHotkey.get(key));
    return ()=>sessions.every((s,i)=>s?.state==='serving' && this.byHotkey.get(keys[i])===s);
  }
  sessionOwner(hotkey: string) { return this.byHotkey.get(hotkey)?.owner; }
  /** Connected hotkeys tied to any of `wallets`, by the hotkey itself or by its registered coldkey. */
  linkedHotkeys(wallets: ReadonlySet<string>): Set<string> {
    const out = new Set<string>();
    if (!wallets.size) return out;
    for (const s of this.byHotkey.values())
      if (s.hello && (wallets.has(s.hello.hotkey) || (s.owner !== undefined && wallets.has(s.owner)))) out.add(s.hello.hotkey);
    return out;
  }
  private dsReady(hello: Hello) {
    const n=hello.gpu_work_devices;
    return n!==undefined && validSize(n) && operatorAllowed(hello.hotkey) &&
      !!this.o.deepSeekReady?.(hello.hotkey,n);
  }

  deepSeekCandidates() {
    return [...this.byHotkey].filter(([,s])=>s.models.has(DS1214)).map(([key])=>key);
  }

  deepSeekStatus(key:string) {
    const s=this.byHotkey.get(key);
    if (!s?.hello || !s.models.has(DS1214)) return undefined;
    if (!this.dsReady(s.hello)) {
      if (this.o.deepSeekReady?.(key,4) || this.o.deepSeekReady?.(key,8))
        return s.hello.gpu_work_devices === undefined ? 'missing_device_count' : 'device_count_mismatch';
      return 'awaiting_ssh';
    }
    if (s.state==='serving' && s.models.get(DS1214)?.verified) return 'verified';
    if (s.state==='pilot' && this.launchEnabled(DS1214)) return 'hardware_verified';
    return 'awaiting_fingerprint';
  }

  // Only calibrated fingerprints can create verified slots. Before calibration,
  // SSH-passed pilots retain launch billing, limits and response labels.
  reconcileDeepSeek() {
    for (const [key,s] of this.byHotkey) {
      const slot=s.models.get(DS1214);
      if (!slot || !s.hello || s.draining || s.models.size!==1 || s.tier!=='open') continue;
      if (isBlockedMiner(key,s.owner) || !operatorAllowed(key)) { this.deny(s.socket,'miner_blocked'); continue; }
      if (!this.dsReady(s.hello)) {
        if (s.state==='serving' || s.state==='pilot') {
          s.state='launch'; slot.verified=false; s.servingSince=undefined;
        }
        continue;
      }
      if (s.state!=='launch' || slot.holding || slot.active) continue;
      if (this.o.fingerprints.has(DS1214)) {
        void this.verifyModels(s).catch(()=>this.deny(s.socket,'verification_failed'));
      } else if (this.launchEnabled(DS1214)) {
        s.state='pilot'; s.servingSince=this.now();
      }
    }
  }

  /** Public connection status only. These records never feed roster or capacity calculations. */
  deepSeekConnections() {
    return this.deepSeekCandidates().flatMap(key=>{
      const s=this.byHotkey.get(key)!;
      if (s.state==='serving' || !s.hello) return [];
      return [{hotkey:key,status:this.deepSeekStatus(key),model:DS1214}];
    });
  }

  /** Include DeepSeek waiting for SSH without admitting those sessions to the capacity roster. */
  hardwareView(): { hotkey: string; capacity: string; declaredDevices?: number; tee: boolean }[] {
    return [...this.byHotkey.values()].filter(s => (s.state === 'serving' || ((s.state==='launch' || s.state==='pilot') && s.models.has(DS1214))) && s.hello).map(s => ({
      hotkey: s.hello!.hotkey, declaredDevices: s.hello!.gpu_work_devices,
      // Informational only: TEE miners are SSH-checked too.
      tee: !!this.o.attestor && s.tier === 'private' && s.attestedAt !== undefined,
      capacity: [s.tier, s.hello!.gpu_work_devices ?? '', ...[...s.models].map(([id, m]) => id + '=' + m.max).sort()].join('|') }));
  }
  /** Stop routing new requests to a miner for a hardware check and wait (up to `waitMs`) for its
   *  in-flight requests to finish, so the timed proof runs on an idle GPU. */
  async holdForCheck(hotkey: string, waitMs: number): Promise<{ idle: boolean; release(): void }> {
    const s = this.byHotkey.get(hotkey);
    if (!s) return { idle: false, release() {} };
    s.spotReplay?.abort('check_started');
    const slots = [...s.models.values()].filter(m => !m.holding);
    for (const m of slots) m.holding = true;
    const until = this.now() + waitMs;
    while ([...s.models.values()].some(m => m.active > 0) && this.now() < until && this.byHotkey.get(hotkey) === s) await Bun.sleep(250);
    return { idle: [...s.models.values()].every(m => m.active === 0), release() { for (const m of slots) m.holding = false; } };
  }
  /** Disconnect sessions banned since they connected; they are refused again on reconnect. */
  enforceBans() {
    for (const s of [...this.sessions.values()])
      if (s.hello && isBlockedMiner(s.hello.hotkey, s.owner)) this.deny(s.socket, 'miner_blocked');
  }
  ownerOf(hotkey: string) { return this.sessionOwner(hotkey) ?? hotkey; }

  /** Other serving miners that could re-run a request for `model`: never the miner itself or anyone
   *  on the same IP. A private-tier request is only ever re-run inside another TEE. */
  peers(model: string, exclude: string, requestTier: Tier, idleOnly = false): string[] {
    const self = this.byHotkey.get(exclude);
    if (!self) return [];
    return [...this.byHotkey.values()].filter(s => s.state === 'serving' && !s.draining && this.ownerOf(s.hello!.hotkey) !== this.ownerOf(exclude)
      && s.models.get(model)?.verified && (this.o.allowSameIpPeers || !self?.ip || s.ip !== self.ip)
      && (!idleOnly || this.spotIdle(s))
      && (requestTier === 'open' || s.tier === 'private')).map(s => s.hello!.hotkey);
  }

  private spotIdle(s: Session) {
    return !s.spotReplay && !s.essayAudit && [...s.models.values()].every(m => !m.active && !m.holding);
  }

  /** A spot replay must start idle and yields to other work, including paid traffic on the last route. */
  async collectIdlePeer(hotkey: string, origin: string, tier: Tier, body: Frame, positions: number): Promise<unknown[]> {
    const peer = this.byHotkey.get(hotkey);
    if ((hasImages(body)&&!this.visionReady(hotkey,body.model)) || !peer || !this.peers(body.model, origin, tier, true).includes(hotkey) || isBlockedMiner(hotkey, peer.owner)) return [];
    const replay = new AbortController();
    peer.spotReplay = replay;
    const deadline = setTimeout(() => replay.abort(), this.o.requestTimeoutMs ?? 120_000);
    try {
      // Use the existing preemptible slot so a paid dispatch can reclaim a one-slot miner.
      const chunks = await this.collectFrom(peer, body, positions, replay.signal, {free: () => true});
      return replay.signal.aborted ? [] : chunks;
    } finally {
      clearTimeout(deadline);
      delete peer.spotReplay;
    }
  }

  /** Run a request on a specific miner and collect its chunks (probes, spot checks), stopping (and
   *  cancelling the rest) once `positions` logprob positions have arrived. */
  async collect(hotkey: string, body: Frame, positions = Infinity): Promise<unknown[]> {
    const s = this.byHotkey.get(hotkey);
    if (!s || s.state !== 'serving') throw new Error('miner_unavailable');
    return this.collectFrom(s, body, positions);
  }

  private async collectFrom(s: Session, body: Frame, positions: number, signal?: AbortSignal, priority?: DispatchPriority) {
    const chunks: unknown[] = [];
    let seen = 0;
    for await (const c of this.run(s, body, signal, undefined, false, priority)) { chunks.push(c); seen += chunkPositions(c).length; if (seen >= positions) break; }
    return chunks;
  }

  /** A request-shaped rejection that no other miner confirmed: count it as an ordinary dispatch failure. */
  dispatchFault(hotkey: string, model: string, status: string, detail?: Detail) {
    this.routeHealth.record(hotkey + '|' + model, false, true, undefined, undefined, 'miner_error:upstream_'+status,detail);
  }

  // Only used after verified capacity. An empty approval set denies every ZDR fallback.
  launchEnabled(model:string) { return this.o.launchOpen?.(model) === true; }

  pickLaunch(model:string, tokens:number, skip?:ReadonlySet<string>, allowed?:ReadonlySet<string>) {
    if (!this.o.launchOpen?.(model)) return null;
    const candidates: string[] = [];
    for (const [key,s] of this.byHotkey) {
      const slot=s.models.get(model);
      if ((model===DS1214 ? s.state!=='pilot' || !this.dsReady(s.hello!) || slot?.holding : s.state!=='launch') || s.draining || !slot || slot.active>=Math.min(2,slot.max) ||
          (allowed && !allowed.has(key)) || skip?.has(key) || isBlockedMiner(key,s.owner) || this.contextLimit(key,model)<tokens) continue;
      candidates.push(key);
    }
    return candidates[Math.floor(Math.random()*candidates.length)] ?? null;
  }

  isLaunch(key:string) { const state=this.byHotkey.get(key)?.state; return state==='launch' || state==='pilot'; }

  /** Customer traffic: stream chunks from a specific miner. Throws if it fails before the first chunk. */
  serve(hotkey: string, body: Frame, signal?: AbortSignal, timing?: DispatchTiming, priority?: DispatchPriority, allowLaunch=false) {
    const s = this.byHotkey.get(hotkey);
    if(hasImages(body)&&!this.visionReady(hotkey,body.model))throw new Error('miner_unavailable');
    if (s && (body.model===DS1214 ? s.state==='pilot' && this.dsReady(s.hello!) && !s.models.get(DS1214)?.holding : s.state==='launch') && priority==='paid' && allowLaunch && this.o.launchOpen?.(body.model) &&
        !isBlockedMiner(hotkey,s.owner) && s.models.has(body.model) && s.models.get(body.model)!.active<2)
      return this.run(s,body,signal,timing,false,priority);
    if (!s || s.state !== 'serving' || !s.models.get(body.model)?.verified) throw new Error('miner_unavailable');
    return this.run(s, body, signal, timing, false, priority);
  }

  serveCapacityProbe(hotkey: string, body: Frame, signal: AbortSignal, essayAudit?: AbortSignal) {
    const session = this.byHotkey.get(hotkey);
    if (session?.state !== 'serving' || session.tier !== 'open' || !session.models.get(body.model)?.verified)
      throw new Error('miner_unavailable');
    const eligible = essayAudit
      ? session.essayAudit?.controller.signal === essayAudit && !essayAudit.aborted && session.hello?.serving_probe_v1 === true
      : supportsCapacityPilot(session.hello?.version) && !session.essayAudit;
    if (!eligible || signal.aborted)
      throw new Error('miner_unavailable');
    return this.run(session, body, signal, undefined, true);
  }

  /** v2 load test (load-test.ts): a synthetic request on a held miner. Any tier, every advertised slot, never marked as a probe
   *  to the miner, and never counted as ordinary or customer work. */
  serveLoadTest(hotkey: string, body: Frame, signal: AbortSignal, onSend?: (at:number)=>void) {
    const session = this.byHotkey.get(hotkey);
    if (session?.state !== 'serving' || session.draining || !session.models.get(body.model)?.verified || signal.aborted) throw new Error('miner_unavailable');
    return this.run(session, body, signal, undefined, 'load', undefined, onSend);
  }

  /** Serving miners for the load-test scheduler: address, coldkey, slots, and whether other gateway work is using them. */
  loadTestView() {
    return [...this.byHotkey.values()].filter(s => s.state === 'serving' && !s.draining && s.hello).map(s => ({
      hotkey: s.hello!.hotkey, ip: s.ip, owner: s.owner, busy: !!s.essayAudit,
      models: [...s.models].map(([id, m]) => ({id, max: m.max, active: m.active, holding: !!m.holding, verified: m.verified && (id !== DS1214 || !!this.dsReady(s.hello!))}))}));
  }

  private async *run(s: Session, body: Frame, signal?: AbortSignal, timing?: DispatchTiming, capacityProbe: boolean | 'load' = false, priority?: DispatchPriority, onSend?: (at:number)=>void): AsyncGenerator<unknown> {
    if (signal?.aborted) throw new Error('cancelled');
    if (s.draining) throw new Error('miner_draining');
    if (body.model === DS1214 && !this.dsReady(s.hello!)) throw new Error('deepseek1214_hardware_unverified');
    const slot = s.models.get(body.model);
    if (!slot) throw new Error('model_not_offered');
    const free = priority && priority !== 'paid' ? priority.free : undefined;
    if (free) {
      const eligible = free(s.hello!.hotkey, body.model);
      if (s.essayAudit || slot.holding || eligible === false || (eligible === undefined && slot.max-slot.active < Math.ceil(slot.max/2))) throw new Error('free_capacity_unavailable');
    }
    const spotReplay = s.spotReplay !== undefined && s.spotReplay.signal === signal;
    if (!spotReplay) s.spotReplay?.abort('other_work_started');
    // Internal liveness checks and paid requests can reclaim the probe's
    // slot. Do not displace a customer or let a probe cause a liveness miss.
    if (!free && !capacityProbe && slot.active === slot.max) slot.yieldVision?.();
    if (priority === 'paid' && slot.active === slot.max) slot.freeWork?.values().next().value?.();
    if (slot.active >= slot.max - (capacityProbe === true ? 1 : 0)) throw new Error('miner_busy');
    // A customer already selected before the hold, or a scheduled integrity check, gets priority.
    if (!free && !capacityProbe) s.essayAudit?.controller.abort('ordinary_work_started');
    let taps: {tap:StreamTap; signal:AbortSignal}[] | undefined;
    if (!free && s.observers) for (const watch of s.observers) {
      if (s.essayAudit && s.essayAudit.controller.signal!==watch.signal) { watch.meter.release(); continue; }
      const tap=watch.meter.start(s.hello!.hotkey,body.model,timing?.passiveTokens,watch.active());
      if (tap) (taps ??= []).push({tap,signal:watch.signal});
    }
    const paid = priority === 'paid' && !!timing && !capacityProbe && !spotReplay;
    // Untimed, unprioritized streams are internal checks. Never use the request body to classify work.
    const unpaid = !!free || !!capacityProbe || spotReplay || (!timing && !priority);
    if (!unpaid && !paid) this.o.gpuWorkPilot?.interrupt(s.socket);
    const id = `srv_${++this.seq}_${Math.random().toString(36).slice(2, 10)}`;
    // A chunk carries at least one token; allow some extra (role, finish, empty keep-alive chunks).
    const maxChunks = Number(body.max_tokens ?? 4096) * 2 + 64;
    const st: Stream = { socket: s.socket, hotkey: s.hello!.hotkey, chunks: [], done: false, queued: 0, bytes: 0, count: 0, maxChunks, sizes: [] };
    const due = performance.now() + STREAM_DEADLINE_MS;
    const deadline = setTimeout(() => { if (!st.done) { st.done = true; st.error = deadlineReason('stream_deadline', due, performance.now()); cancel(); st.wake?.(); } }, STREAM_DEADLINE_MS);
    this.streams.set(id, st); slot.active++; slot.starts = (slot.starts ?? 0) + 1;
    if (!capacityProbe) s.ordinaryStarts = (s.ordinaryStarts ?? 0) + 1;
    if (!free && timing) slot.customerStarts = (slot.customerStarts ?? 0) + 1;
    const cancel = () => { try { s.socket.send(JSON.stringify({ type: 'cancel', id })); } catch {} };
    const onAbort = () => { cancel(); st.done = true; st.error ??= 'cancelled'; st.wake?.(); };
    // Free work is interruptible. Deliver cancel before the new paid serve frame on the same socket.
    let released = false;
    const vision = !!signal && s.visionProbe === signal;
    const preempt = () => {
      if (released) return;
      released = true; slot.active--; slot.freeWork?.delete(preempt);
      if (vision) {
        delete slot.yieldVision;
        // A completed response (including a rejection) still has to be graded.
        if (st.done) return;
      }
      st.chunks.length = 0; st.sizes.length = 0; st.error = 'free_preempted'; onAbort();
    };
    if (free) (slot.freeWork ??= new Set()).add(preempt);
    if (vision) slot.yieldVision = preempt;
    const abort = spotReplay ? preempt : onAbort;
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = this.o.requestTimeoutMs ?? 120_000;
    const sent = performance.now();
    let firstAt = 0, lastAt = 0, firstTokens = 0, finished = false;
    if (timing) st.generated = chunk => {
      lastAt = performance.now();
      if (firstAt) return;
      firstAt = lastAt;
      if (!free) this.recordTtft(st.hotkey, body.model, firstAt - sent, timing.promptTokens);
      timing.first();
      firstTokens = timing.firstTokens?.(chunk) ?? 0;
      if (!timing.delivered) st.generated = undefined;
    };
    let dispatched = false;
    let settle: ((confirmedAt?:number)=>void)|undefined;
    try {
      const mark = capacityProbe === true && s.hello?.serving_probe_v1 ? {capacity_probe:true} : {};
      const frame = JSON.stringify({ type: 'serve', id, body, ...mark });
      const sentAt = performance.now();
      // Bun returns zero if the frame was dropped. Negative means queued under backpressure.
      if (paid) settle=timing.recovery?.reserve?.();
      const dispatchTime=settle ? this.now() : 0;
      let sentBytes: unknown;
      try { sentBytes = s.socket.send(frame); } catch { throw new Error('gateway_send'); }
      if (sentBytes === 0) throw new Error('gateway_send');
      if (settle && typeof sentBytes==='number' && sentBytes>0) {
        settle(dispatchTime);
        settle=undefined;
      }
      if (paid || unpaid) {
        // Require immediate delivery to the socket. Holds, queued writes and miner claims are insufficient.
        const confirmed = typeof sentBytes === 'number' && Number.isFinite(sentBytes) && sentBytes > 0 &&
          !st.done && !signal?.aborted && s.state === 'serving' && !s.draining && slot.verified && this.byHotkey.get(st.hotkey) === s;
        // Never extend this window on miner chunks. A stalled stream cannot shelter future samples.
        if (confirmed && paid) { st.paidSession = s; st.paidSlot = slot; }
        if (confirmed && unpaid) st.unpaid = {session: s, until: this.now() + Math.min(timeout, 15_000)};
        this.o.gpuWorkPilot?.interrupt(s.socket, paid && confirmed, unpaid && confirmed);
      }
      onSend?.(sentAt);
      dispatched = true;
      while (true) {
        // A backpressured write is only confirmed when this stream gets a miner response.
        if (settle && (st.chunks.length || (st.done && !st.error) || st.error?.startsWith('miner_error:'))) {
          settle(dispatchTime);
          settle=undefined;
        }
        if (st.chunks.length) {
          st.queued -= st.sizes.shift() ?? 0;
          const chunk=st.chunks.shift();
          yield chunk;
          if (taps && generatedDelta(chunk)) for (const t of taps) if (!t.signal.aborted) t.tap.output();
          continue;
        }
        if (st.done) { if (st.error) throw Object.assign(new Error(st.error),{rejection:st.rejection}); finished = true; return; }
        await new Promise<void>(resolve => {
          st.wake = resolve;
          const idleDue = performance.now() + timeout;
          st.idle = setTimeout(() => { if (st.done) return; st.done = true; st.error = deadlineReason('miner_timeout', idleDue, performance.now()); cancel(); resolve(); }, timeout);
        });
        clearTimeout(st.idle); st.wake = undefined;
      }
    } finally {
      settle?.();
      if (taps) for (const t of taps) if (!t.signal.aborted) t.tap.end(finished && !st.error && !signal?.aborted);
      if (!free && timing && dispatched && st.done && st.error !== 'gateway_stall' && !signal?.aborted && !timing.draining()) {
        const timeout = st.error === 'miner_timeout' || st.error === 'stream_deadline';
        const error = st.error === 'miner_disconnected' || st.error?.startsWith('miner_error:') || st.error === 'bad_chunk' || st.error === 'stream_limit';
        // A request-shaped rejection (400/413/422) may be the customer's fault. The caller decides, and records a miner
        // fault through dispatchFault() unless corroborated by another miner before output.
        if (s.spotEviction && st.error === 'miner_disconnected') {
          this.routeHealth.interrupted(st.hotkey + '|' + body.model);
          console.info(JSON.stringify({event:'spot_dispatch_interrupted',hotkey:st.hotkey,model:body.model,at:Date.now()}));
        } else if (clientRejection(st.error) && !firstAt && !finished) { /* judged by the caller */ } else {
        const tps = finished && firstAt && lastAt > firstAt && timing.delivered ? decodeRate(timing.delivered() - firstTokens, lastAt-firstAt) : undefined;
        const normalized = (firstAt-sent) / (1 + Math.max(0,timing.promptTokens-1000)/4000);
        const beforeStream = st.count===0 && !firstAt && st.error?.startsWith('miner_error:');
        if (beforeStream) {
          const name=st.error!.slice('miner_error:'.length);
          const cause=/^(UnicodeEncodeError|ValueError|OverflowError|RecursionError|ReadTimeout|ConnectTimeout|RemoteProtocolError|ConnectError|ReadError|WriteError|upstream_[45]\d\d)$/.test(name) ? name : 'other';
          console.info(JSON.stringify({event:'dispatch_failure',hotkey:st.hotkey,model:body.model,cause,at:Date.now()}));
        }
        this.routeHealth.record(st.hotkey + '|' + body.model, timeout, !!error, tps, normalized, st.error, undefined,
          beforeStream && timing.evidence ? undo=>timing.evidence!.add(st.hotkey,s.owner,s.ip,st.error!,undo) : undefined);
        }
      }
      signal?.removeEventListener('abort', abort);
      clearTimeout(st.idle); clearTimeout(deadline);
      if (!st.done) cancel();  // consumer stopped early
      if (slot.yieldVision === preempt) delete slot.yieldVision;
      this.streams.delete(id); slot.freeWork?.delete(preempt); if (!released) slot.active--; this.reportDrain(s);
    }
  }

  private reportDrain(s: Session) {
    if (!s.draining || (s.state !== 'serving' && s.state !== 'launch' && s.state !== 'pilot')) return;
    const active = [...s.models.values()].reduce((n, slot) => n + slot.active, 0);
    s.socket.send(JSON.stringify({type: 'draining', active}));
  }

  private streamFrame(s: Session, f: Frame, size: number) {
    const st = typeof f.id === 'string' ? this.streams.get(f.id) : undefined;
    // Frames for streams this miner does not own are ignored, never crossed over.
    if (!st || st.socket !== s.socket || !s.hello || st.hotkey !== s.hello.hotkey || st.done) return;
    if (f.type === 'chunk') {
      st.bytes += size; st.count++;
      if (f.data === null || typeof f.data !== 'object') { st.done = true; st.error = 'bad_chunk'; }
      else if (st.count > st.maxChunks || st.bytes > MAX_STREAM_BYTES || st.queued + size > MAX_QUEUED) {
        // A miner flooding a stream: end it (the customer gets what was delivered) and drop the queue.
        st.done = true; st.error = 'stream_limit'; st.chunks.length = 0; st.sizes.length = 0; st.queued = 0;
        try { s.socket.send(JSON.stringify({ type: 'cancel', id: f.id })); } catch {}
      }
      else {
        if (st.generated && generatedDelta(f.data)) st.generated(f.data);
        st.chunks.push(f.data); st.sizes.push(size); st.queued += size; }
    } else if (f.type === 'done') st.done = true;
    else {
      st.done = true;
      st.error = 'miner_error:' + String(f.message ?? '').slice(0, 200);
      if (f.message === 'upstream_400') st.rejection = rejectionDetail(f.reason, f.parameter);
      if (f.message === 'upstream_400:context_length') st.rejection = rejectionDetail('context_length', 'unknown');
    }
    st.wake?.();
  }
}
