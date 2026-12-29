import {ModerationOutage} from './free-moderation';
import {grids,prepareImages} from './vision';
import { rejectionDetail, type Rejection, type Outcome } from './rejection-audit';
import type { RecoveryTicket } from './qualification-controller';
import { dispatchReason, RetryEvidence } from './route-health';
import type { PaidRosters } from './paid-roster';
import type { PaidRostersV2 } from './roster-v2';
import { MINIMUM_REWARD_VERSION, OUTDATED_FACTOR } from './version-weights';
import { RECOMMENDED_MINER_VERSION } from './identity';
import type {ZdrPolicy} from './zdr';
import type { Server, ServerWebSocket } from 'bun';
import { StopLimitError, validateChat, type ChatRequest } from './lib/chat';
import { estimatePrompt, estimateTokens, OutputCounter, promptBand } from './lib/tokens';
import { minerChoice, type MinerChoice } from './lib/chunk';
import { encodeEvent, DONE } from './lib/sse';
import { ApiError, publicError } from './lib/errors';
import type { ContextLimits } from './context';
import { ALL, OPEN, PRIVATE, clientRejection, type FreeEligibility, type Hub, type Socket } from './hub';
import type { Epochs } from './scoring';
import type { SpotChecker } from './spot';
import { MIN_SPOT_POSITIONS, minerRequest, type Position } from './verify';
import type { RateLimiter } from './limits';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Metrics } from './metrics';
import { parseAvoidWallets } from './miner-bans';
import { hardwareRoutes, type HardwareConfig, type HardwareStore } from './hardware';

const MAX_OUTPUT = 32_768;
const DEFAULT_OUTPUT = 4_096;

// Keep the internal blocked[] contract. A skipped check is logged separately
// from a clean classification. Never retry, retain or log customer content.
function skipOutage(deps:AppDeps,signal:AbortSignal,kind:'image'|'text',error:unknown){
  signal.throwIfAborted();
  if(!(error instanceof ModerationOutage))throw error;
  deps.metrics?.inc('kitani_free_moderation_skipped_total',{kind,reason:error.reason});
  console.warn(JSON.stringify({event:'free_moderation_skipped',kind,reason:error.reason}));
}

export interface AppDeps {
  audit400?: (row:Rejection, outcome:Outcome)=>void;
  freeEligible?: FreeEligibility;
  paidRosters?: PaidRosters;
  /** SN132 v2 roster (KITANI_V2_FROM_EPOCH). Takes over the capacity view and hotkey lookup when set. */
  rostersV2?: PaidRostersV2;
  supportToken?: string;
  supportWindow?: { since: string; zdrPicks: number; overflow:boolean; pairs:Map<string,{eligible:number;picked:number;served:number}> };
  zdrPolicy?: ZdrPolicy;
  minerUids?: () => Promise<Record<string, number>>;
  context: ContextLimits; hub: Hub; epochs: Epochs; spot?: SpotChecker;
  limits?: { handshakes: RateLimiter };
  /** Shared secret api2 presents on /internal/*; unset = no traffic is accepted. */
  internalKey?: string;
  moderateFreeImage?: (url:string, signal:AbortSignal) => Promise<boolean>;
  moderateFreeBatch?: (input: string[], signal: AbortSignal) => Promise<boolean[]>;
  metrics?: Metrics;
  /** Bearer token for GET /metrics; unset = metrics not served. */
  metricsToken?: string;
  /** Set on shutdown: refuse new requests and miner connections, finish in-flight ones. */
  draining?: boolean;
  /** Behind our own reverse proxy: take the client IP from the last X-Forwarded-For hop it added. */
  trustProxy?: boolean;
  /** Tier for requests without X-Kitani-Tier (default private). */
  defaultTier?: 'private' | 'open';
  /** Each model's own tokenizer, for billing. */
  tokenizers?: Map<string, { count(text: string): number }>;
  /** SSH hardware verification (docs/HARDWARE.md); unset = its endpoints answer 404. */
  hardware?: { config: HardwareConfig; store: HardwareStore; checker: { sha256: string } };
}

export function clientIp(request: Request, peer: string, trustProxy: boolean) {
  if (!trustProxy) return peer;
  const hops = request.headers.get('x-forwarded-for')?.split(',').map(h => h.trim()).filter(Boolean);
  return hops?.length ? hops[hops.length - 1] : peer;
}

const SPOT_POSITIONS = 64;

/**
 * Output tokens for billing, counted by the gateway, never taken from the miner.
 *
 * With the model's tokenizer (production), the delivered text (content, reasoning in either field
 * name, tool calls) is tokenized here. The miner's logprob entries (one per generated token) give the
 * exact count including the few markup tokens a reasoning or tool parser strips from the text, so they
 * are used, but only up to the tokenizer's count plus that small allowance: padding them earns nothing.
 * Without a tokenizer (tests, development) a bytes/4 estimate with the same rule applies.
 *
 * `missingLogprobs()`: a real model server always returns the logprobs the gateway asks for. A reply
 * with text but (almost) no logprobs is a miner avoiding spot checks.
 */
export class TokenCounter {
  private text: OutputCounter;
  private positions = 0;
  /** `tools`: whether the request offered tools; without them, tool-call text is neither billed nor delivered. */
  constructor(private tokenizer?: { count(text: string): number }, private tools = true) { this.text = new OutputCounter(); }
  /** A raw miner chunk, read exactly as the gateway reads it for delivery. */
  add(chunk: unknown) { this.addChoice(minerChoice(chunk, this.tools)); }
  /** Bills the canonical choice: the same object that is delivered, and the same logprob entries that are spot-checked. */
  addChoice(c: MinerChoice | null) {
    if (!c) return;
    this.positions += c.logprobs.length;
    this.text.add(c.delta);
  }
  /** Tokens in the delivered text. */
  delivered() { return this.tokenizer ? this.tokenizer.count(this.text.delivered()) : this.text.count(); }
  observationCount() { return this.tokenizer && this.text.delivered().length<=32_768 ? this.delivered() : null; }
  private allowance(d: number) {
    // Parser-stripped markup: think tags, end-of-turn, per-tool-call wrapper. Text estimate gets more room.
    return this.tokenizer ? Math.ceil(d * 1.02) + 8 + 16 * this.text.toolCalls : Math.ceil(d * 1.5) + 16 + 16 * this.text.toolCalls;
  }
  count() {
    const d = this.delivered();
    // Never below the gateway's own count of what was delivered (tool-call logprobs may be missing).
    return this.positions > 0 ? Math.min(Math.max(this.positions, d), this.allowance(d)) : d;
  }
  /** Judged on text outside tool calls only: vLLM before 0.31 drops logprobs for tool-call argument tokens its
   *  parser buffers (arrays, objects, numbers), so an honest tool call can arrive with far fewer positions. */
  missingLogprobs() {
    const t = this.text.deliveredOutsideToolCalls(), d = this.tokenizer ? this.tokenizer.count(t) : estimateTokens(t);
    // A reply of tool calls alone still needs some logprobs: every delta vLLM emits carries its step's, so none at all
    // is a miner hiding from spot checks.
    return (d >= 8 && this.positions < d * 0.5) || (this.positions === 0 && this.delivered() >= 8);
  }
  /** 8+ tokens delivered, but too few logprobs to spot-check (a long tool call on vLLM < 0.31 can arrive with 1-3,
   *  since its parser drops buffered tokens' logprobs). Not a penalty: the job is billed but not credited to the
   *  miner, so dodging spot checks this way earns nothing. */
  uncheckable() { return !this.missingLogprobs() && this.delivered() >= 8 && this.positions < MIN_SPOT_POSITIONS; }
  source() {
    if (this.positions === 0) return 'text';
    return this.positions <= this.allowance(this.delivered()) ? 'logprobs' : 'capped';
  }
}

/** The chunk api2 receives: the canonical choice (lib/chunk.ts, exactly what is billed) under the job id, no
 *  miner-reported usage, and only the logprobs the customer asked for (the gateway always requests them). */
function clean(c: MinerChoice | null, id: string, model: string, logprobs: number | null) {
  const choices = c ? [{ index: 0, delta: c.delta, finish_reason: c.finish_reason,
    ...(logprobs !== null && c.logprobs.length ? { logprobs: { content: c.logprobs.map(e => ({ token: e.token,
      ...(e.logprob !== undefined ? { logprob: e.logprob } : {}), ...(e.bytes ? { bytes: e.bytes } : {}), top_logprobs: e.top.slice(0, logprobs) })) } } : {}) }] : [];
  return { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices };
}

/**
 * Tier for a request from api2: `X-Kitani-Tier: private` insists on TEE miners; otherwise the gateway's
 * default applies (open = any admitted miner).
 */
function tiersFor(request: Request, fallback: 'private' | 'open' = 'private') {
  const raw = request.headers.get('x-kitani-tier')?.trim().toLowerCase();
  const v = raw ? raw : fallback;
  if (v === 'private') return PRIVATE;
  if (v === 'open') return ALL;
  throw new ApiError(422, 'X-Kitani-Tier must be private or open.');
}

/** Identifies a conversation by its stable start (system prompt + first user message), which every later turn
 *  repeats, so its requests go to the miner whose prefix cache already holds it. Kept in memory only, hashed. */
/** Conversation affinity, scoped to the customer: one account's prefix never pins another account's
 *  requests, so a miner cannot claim a popular prefix by serving it once for itself. */
function affinityKey(body: any, customer = ''): string | undefined {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const end = msgs.findIndex((m: any) => m?.role === 'user');
  if (end < 0) return undefined;
  return createHash('sha256').update(JSON.stringify([customer, body.model, body.tools ?? null, msgs.slice(0, end + 1)])).digest('base64url');
}

const JOB_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Anything the subnet cannot take before the first token: 429, so api2 moves the request to managed capacity. */
const unavailable = (message: string) => new ApiError(429, message, 'provider_capacity_full');

function sameKey(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * POST /internal/v1/chat/completions: called only by api2 (api.kitani.ai), which authenticates the customer,
 * enforces their limits, reserves and settles the bill, and falls back to managed capacity on 429. The gateway
 * picks a miner, counts usage itself (miner-reported usage is ignored) and returns it for api2 to bill.
 */
export async function chat(deps: AppDeps, request: Request, zdr=false, free=false): Promise<Response> {
  const started = performance.now();
  const token = request.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!deps.internalKey || !token || !sameKey(token, deps.internalKey)) throw new ApiError(401, 'Unauthorized.', 'authentication_error');
  if (deps.draining) throw unavailable('Gateway is restarting.');
  const jobId = request.headers.get('x-kitani-job-id') ?? '';
  if (!JOB_ID.test(jobId)) throw new ApiError(422, 'x-kitani-job-id is required.');
  let body: ChatRequest;
  try {
    body = validateChat(await request.json());
  } catch (e) {
    if (e instanceof StopLimitError) deps.metrics?.inc('kitani_subnet_stop_limit_rejections_total');
    if (e instanceof ApiError) throw e;
    throw new ApiError(422, 'Invalid JSON body.');
  }
  if (free && !['qwen/qwen4-35b-a3b','qwen/qwen4-35b-a3b-uncensored','qwen/qwen4-35b-a3b-abliterated','qwen/qwen3.8-27b-uncensored'].includes(body.model))
    throw new ApiError(403, 'This model requires paid traffic.');
  const priority = free ? {free:deps.freeEligible ?? (() => undefined)} : 'paid';
  const tiers = tiersFor(request, zdr?'open':deps.defaultTier);
  for(const m of body.messages)if(Array.isArray(m.content)&&m.content.some(p=>!p||!['text','image_url'].includes(p.type)))
    throw new ApiError(422,'Unsupported subnet content part.');
  const patches=await prepareImages(body,free);
  if(free && patches){
    // Only the re-encoded image may leave this gateway for the free policy check.
    const image=body.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).find(p=>p.type==='image_url');
    if(!deps.moderateFreeImage || !image)throw new ApiError(503,'Image moderation unavailable.');
    const blocked=await deps.moderateFreeImage(image.image_url.url,request.signal).catch(error=>{
      skipOutage(deps,request.signal,'image',error);
      return false;
    });
    if(blocked!==false)throw new ApiError(403,'Image rejected by the free content policy.');
  }
  const allowLaunch = !patches && !free && tiers.has('open') && deps.hub.launchEnabled(body.model) &&
    !!deps.tokenizers?.has(body.model);
  // Prefer the miner with the lowest measured time to first token.
  const fastest = request.headers.get('x-kitani-routing')?.trim().toLowerCase() === 'ttft';
  // Self traffic: api2 sends every wallet linked to the paying account. Miners whose hotkey or
  // coldkey is one of them never serve the request.
  let avoid: Set<string>;
  try { avoid = parseAvoidWallets(request.headers.get('x-kitani-avoid-wallets')); }
  catch { throw new ApiError(422, 'x-kitani-avoid-wallets is invalid.'); }
  const customer = (request.headers.get('x-kitani-customer') ?? '').slice(0, 200);
  // The customer's ISO country as api2 sees it (CF-IPCountry). Only the two letters are kept, for the US latency bar.
  const country = (request.headers.get('x-kitani-customer-country') ?? '').trim().toUpperCase();
  let firstTokenMs: number | undefined, dispatchedAt = 0;
  const window = zdr ? deps.supportWindow : undefined;
  const count = (hotkey:string,field:'eligible'|'picked'|'served') => {
    if (!window) return;
    const key=hotkey+'|'+body.model;
    let row=window.pairs.get(key);
    if (!row) {
      if(window.pairs.size>=4096){window.overflow=true;return;}
      row={eligible:0,picked:0,served:0};window.pairs.set(key,row);
    }
    row[field]++;
  };
  const refusingOwners=new Set<string>();
  let recovery:RecoveryTicket={};
  const pick = async (exclude?: ReadonlySet<string>) => {
    recovery={}; // Each retry owns its own dispatch ticket.
    let allowed: ReadonlySet<string>|undefined;
    if(zdr){
      // Missing policy/database errors fail closed before sending any prompt.
      if(!deps.zdrPolicy)throw unavailable('ZDR routing is unavailable.');
      try {allowed=await deps.zdrPolicy.approvedHotkeys(hotkey => deps.hub.sessionOwner(hotkey), true);}
      catch {throw unavailable('ZDR approvals are unavailable.');}
      if (!allowed?.size) throw unavailable('No approved ZDR subnet miner is free.');
    }
    if(patches){
      allowed=new Set(deps.hub.hotkeys().filter(h=>(!allowed||allowed.has(h))&&deps.hub.visionReady(h,body.model)));
      if(!allowed.size)throw unavailable('No verified image capacity available.');
    }
    const linked = deps.hub.linkedHotkeys(avoid);
    if (linked.size && !exclude) deps.metrics?.inc('kitani_subnet_self_linked_skips_total');
    const skip = linked.size ? new Set([...linked, ...(exclude ?? [])]) : exclude;
    // Prefer an independent retry within the original tier, approval and self-traffic filters.
    const route=(excluded?:ReadonlySet<string>)=>deps.hub.pick(body.model,tiers,excluded,allowed,affinityKey(body, customer),fastest,window && !exclude ? hot=>count(hot,'eligible') : undefined, priority, contextTokens, recovery);
    const siblings=refusingOwners.size ? deps.hub.linkedHotkeys(refusingOwners) : undefined;
    const verified=(siblings?.size ? route(new Set([...(skip??[]),...siblings])) : null) ?? route(skip);
    if (verified) return verified;
    if (allowLaunch && (!zdr || allowed?.size)) {
      const launch = deps.hub.pickLaunch(body.model,contextTokens,skip,allowed);
      if (launch) return launch;
    }
    if (deps.hub.contextFits?.(body.model, contextTokens, tiers, allowed, linked) === false)
      throw new ApiError(400, 'Prompt exceeds max context for this model.', 'context_length_exceeded');
    return null;
  };
  if (!allowLaunch && !deps.hub.models(tiers).includes(body.model)) throw unavailable(`No subnet miner serves ${body.model}.`);
  if (Number(body.n ?? 1) !== 1) throw new ApiError(422, 'n must be 1.');
  const explicit = body.max_tokens !== undefined || body.max_completion_tokens !== undefined;
  let maxOutput = Math.min(Number(body.max_tokens ?? body.max_completion_tokens ?? DEFAULT_OUTPUT), MAX_OUTPUT);
  // Prompt tokens: the model's tokenizer when the gateway has it (byte estimates are far off for digits,
  // code and CJK), refined at the end by the miner's exact count within this band.
  const tk = deps.tokenizers?.get(body.model);
  const band = tk ? promptBand(body, tk) : undefined;
  if(patches){
    if(!band)throw unavailable('Image tokenizer unavailable.');
    band.floor+=patches;
    band.ceiling+=patches+64;
  }
  const inputTokens = band ? Math.ceil((band.floor + band.ceiling) / 2) : estimatePrompt(body);
  const reservedHeader = Number(request.headers.get('x-kitani-input-reserved'));
  const reservedInput = Number.isSafeInteger(reservedHeader) && reservedHeader > 0 ? reservedHeader : estimatePrompt(body);
  // api2 sets this flag only when the byte bound exceeds the free account's input limit.
  // Require the locally pinned tokenizer before admitting such a request.
  if (free && request.headers.get('x-kitani-check-prompt-limit') === '1' &&
      (!band || !Number.isSafeInteger(reservedHeader) || band.ceiling > reservedHeader)) {
    throw unavailable('Free input token limit could not be satisfied.');
  }
  try { maxOutput = await deps.context.checkContext(body.model, inputTokens, maxOutput, explicit); }
  catch (error) { if (error instanceof ApiError && error.status === 400) throw error; throw unavailable('Request does not fit the subnet context window.'); }
  const contextTokens = (band?.ceiling ?? inputTokens) + maxOutput;
  if (zdr && deps.supportWindow) deps.supportWindow.zdrPicks++;
  const picked = await pick();
  if (picked) count(picked,'picked');
  if (!picked) throw unavailable(zdr?'No approved ZDR subnet miner is free.':'No subnet miner is free.');

  const wantLogprobs = body.logprobs === true ? Math.min(Math.max(Number(body.top_logprobs ?? 0), 0), 20) : null;
  const upstream = minerRequest(body, maxOutput, Math.max(5, wantLogprobs ?? 0));
  const positions: Position[] = [];
  const observe = (c: MinerChoice | null) => { if (c && positions.length < SPOT_POSITIONS)
    for (const e of c.logprobs.slice(0, SPOT_POSITIONS - positions.length)) {
      positions.push({ token: e.token, ...(e.logprob === undefined ? {} : { logprob: e.logprob }),
        top: e.top.map(t => ({ token: t.token, logprob: t.logprob })) });
    }
  };
  // Tool calls are only delivered and billed when the customer offered tools (`functions` never reaches a miner).
  const tools = Array.isArray(body.tools) && body.tools.length > 0;
  const abort = new AbortController();
  request.signal.addEventListener('abort', () => abort.abort(), { once: true });
  const counter = new TokenCounter(tk, tools);
  let observedCount: number | null | undefined;
  const passiveTokens = tk && !zdr && body.stream === true ? () => {
    if (observedCount===undefined) observedCount=counter.observationCount();
    return observedCount;
  } : undefined;
  const sampleDecode = tk && Math.random() < 0.25 ? {
    firstTokens: (chunk: unknown) => { const first = new TokenCounter(tk, tools); first.add(chunk); return first.delivered(); },
    delivered: () => counter.delivered(),
  } : {};

  // Wait for the first chunk: a dead miner is then a clean 429 and api2 serves the request elsewhere.
  // The picked miner can fail before its first token: try up to two others.
  let hotkey: string | null = picked, iterator!: AsyncIterator<unknown>, head: unknown[] = [], served = false, tier = deps.hub.tierOf(picked) ?? 'private';
  let provisional = false;
  const tried = new Set<string>();
  // Snapshot registered owners before dispatch. Hotkey siblings cannot corroborate
  // each other. Transport errors and 5xx are accounted independently in Hub.
  const rejected = new Map<string,string>();
  let contextRejections = 0;
  const evidence = new RetryEvidence();
  const outcomes:string[] = [];
  const diagnostics:Rejection[]=[];
  const report = (result:Outcome) => {
    for (const row of diagnostics) {
      try { deps.audit400?.(row,result); } catch { console.warn('upstream_400_audit_failed'); }
    }
    if (outcomes.length && !free) console.info(JSON.stringify({event:'dispatch_retry',model:body.model,outcomes,result}));
  };
  for (let attempt = 0; attempt < 3 && hotkey && !abort.signal.aborted; attempt++) {
    const owner=deps.hub.sessionOwner(hotkey);
    tried.add(hotkey); tier = deps.hub.tierOf(hotkey) ?? tier;
    const firstToken = new AbortController();
    const deadline = zdr && body.model === 'z-ai/glm-5.3-flash-uncensored'
      ? setTimeout(() => firstToken.abort(), Math.max(0, Math.min(18_000, 40_000 - (performance.now() - started))))
      : undefined;
    try {
      dispatchedAt = performance.now(); firstTokenMs = undefined;
      provisional = allowLaunch && deps.hub.isLaunch(hotkey);
      iterator = deps.hub.serve(hotkey, upstream, deadline === undefined ? abort.signal : AbortSignal.any([abort.signal, firstToken.signal]), {...sampleDecode, evidence, recovery, passiveTokens, promptTokens:inputTokens,
        draining:()=>!!deps.draining, first:()=>{
          // Same normalization as routing: prompt-adjusted time to first token from dispatch to this miner.
          firstTokenMs = (performance.now()-dispatchedAt) / (1 + Math.max(0, inputTokens-1000)/4000);
          deps.metrics?.observe('kitani_subnet_ttft_seconds', (performance.now()-started)/1000,{tier});
        }}, priority, provisional)[Symbol.asyncIterator]();
      // Served means generated: read (and hold) chunks until one carries output the customer receives. A stream that
      // ends first (no chunk, or only empty, role, finish, usage or malformed chunks) served nothing: next miner.
      head = [];
      while (true) {
        const n = await iterator.next();
        if (n.done) { await iterator.return?.(undefined); throw new Error('empty_stream'); }
        head.push(n.value);
        if (minerChoice(n.value, tools)?.generated) break;
      }
      served = true;
      break;
    } catch (error) {
      if (abort.signal.aborted || deps.draining) {
        outcomes.push(deps.draining ? 'gateway_draining' : 'cancelled');
        break;
      }
      const status = clientRejection(error);
      // A context label from the miner alone is not proof of oversized input.
      const overContext = status === '400' && contextTokens > (deps.hub.contextLimit?.(hotkey, body.model) ?? Infinity);
      if (status === '400') {
        const d = (error as {rejection?:unknown} | null)?.rejection as Partial<Rejection> | undefined;
        const detail = overContext ? rejectionDetail('context_length','unknown') : rejectionDetail(d?.reason,d?.parameter);
        diagnostics.push({hotkey, ...detail, source:overContext ? 'gateway' :
          detail.reason==='unknown' && detail.parameter==='unknown' ? 'unknown' : 'miner'});
        if (free && !overContext) report('free');
      }
      if (overContext) {
        outcomes.push('context_length');
        contextRejections++;
        deps.metrics?.inc('kitani_subnet_context_rejections_total');
      } else {
        if (free) throw unavailable('Free subnet capacity is unavailable.');
        const reason = firstToken.signal.aborted ? 'first_token_deadline' : dispatchReason(error);
        outcomes.push(reason);
        if (status) {
          const matched = [...rejected.values()].includes(status);
          rejected.set(hotkey, status);
          if (owner) refusingOwners.add(owner);
          if (matched && refusingOwners.size >= 2 && rejected.size>=2) break;
        } else if (!['gateway_stall','gateway_send','dispatch_unavailable','first_token_deadline'].includes(reason)) {
          deps.metrics?.inc('kitani_subnet_miner_failures_total', { tier: deps.hub.tierOf(hotkey) ?? 'gone' });
        }
      }
      if (attempt < 2) hotkey = await pick(tried);
    } finally {
      clearTimeout(deadline);
    }
  }
  if (!served && (abort.signal.aborted || deps.draining)) {
    report('interrupted');
    throw unavailable('Subnet dispatch interrupted.');
  }
  if (!served && rejected.size >= 2 && refusingOwners.size >= 2) {
    const codes = new Set(rejected.values());
    deps.metrics?.inc('kitani_subnet_client_rejections_total', {status:codes.size===1 ? [...codes][0]! : 'mixed'});
    report('client_rejection');
    throw new ApiError(400, 'The model server rejected the request parameters.');
  }
  for (const [key,status] of rejected) {
    deps.hub.dispatchFault(key, body.model, status, diagnostics.find(row=>row.hotkey===key));
    deps.metrics?.inc('kitani_subnet_miner_failures_total', {tier:deps.hub.tierOf(key) ?? 'gone'});
  }
  if (!served && tried.size===3 && outcomes.length===3 && outcomes.every(reason=>reason==='miner_error') && evidence.reconcile())
    console.info(JSON.stringify({event:'shared_input_failure',model:body.model,attempts:3}));
  report(served ? 'served' : 'exhausted');
  if (!served || !hotkey) {
    if (contextRejections && contextRejections === tried.size) throw new ApiError(400, 'Prompt exceeds max context for this model.', 'context_length_exceeded');
    throw unavailable('Subnet miners did not respond.');
  }
  count(hotkey,'served');
  const minerHotkey = hotkey;

  // The miner's prefix-cache hits: trusted only downward, since reporting more lowers the miner's own paid credit.
  // Never for ZDR, so cache timing cannot reveal whether another customer sent the same prefix.
  let minerCached = 0, minerPrompt: number | undefined;
  const cachedFrom = (raw: any) => {
    const c = raw?.usage?.prompt_tokens_details?.cached_tokens; if (Number.isSafeInteger(c) && c > 0) minerCached = c;
    const p = raw?.usage?.prompt_tokens; if (Number.isSafeInteger(p) && p > 0) minerPrompt = p;
  };
  let settling: Promise<{ prompt_tokens: number; completion_tokens: number; total_tokens: number; prompt_tokens_details: { cached_tokens: number } }> | undefined;
  const finish = () => settling ??= (async () => {
    deps.metrics?.observe('kitani_subnet_request_seconds', (performance.now() - started) / 1000, { tier });
    const completion = Math.min(counter.count(), maxOutput);
    deps.metrics?.inc('kitani_subnet_usage_source_total', { source: counter.source() });
    // Credit is the amount api2 finally charges for this job, looked up when the epoch closes.
    if (counter.uncheckable()) deps.metrics?.inc('kitani_subnet_uncheckable_total', { tier });
    else if (!free && !provisional) await deps.epochs.recordServed(jobId, minerHotkey, body.model, {zdr, region: /^[A-Z]{2}$/.test(country) ? country : undefined, ttftMs: firstTokenMs})
      .catch(e => console.error('record served', e));
    if (provisional) deps.metrics?.inc('kitani_subnet_launch_requests_total',{model:body.model});
    else if (!free && counter.missingLogprobs()) {
      // A real model server always sends the logprobs it was asked for: this miner is dodging spot checks.
      deps.metrics?.inc('kitani_subnet_missing_logprobs_total', { tier });
      await deps.epochs.recordCheck(minerHotkey, 'spot', false, body.model, 'missing_logprobs').catch(e => console.error('record check', e));
      deps.hub.penalize(minerHotkey, body.model, 'missing_logprobs');
    } else if(!free && !zdr && !(body.model.startsWith('qwen/qwen4-35b-a3b') && !patches && inputTokens > 2048)) deps.spot?.maybe(body.model, upstream, minerHotkey, tier, positions);
    // ZDR conversations are never retained for or replayed to spot verifiers/reference workers.
    deps.metrics?.inc('kitani_subnet_completion_tokens_total', { tier }, completion);
    // Never bill above the input api2 reserved for this job (its settlement refuses more); api2 sends that
    // number, and older api2 builds reserved the byte estimate.
    // Images use only the gateway's normalized patch count and local text floor.
    // Ignore reported template overhead and cap at any lower positive upstream count.
    const exact = patches && band ? Math.min(band.floor,minerPrompt??band.floor) : band ? Math.min(Math.max(minerPrompt ?? inputTokens, band.floor), band.ceiling) : inputTokens;
    const prompt = Math.max(1, Math.min(exact, reservedInput));
    const cached = zdr ? 0 : Math.min(minerCached, prompt);
    deps.metrics?.inc('kitani_subnet_cached_tokens_total', { tier, model: body.model }, cached);
    deps.metrics?.inc('kitani_subnet_prompt_tokens_total', { tier, model: body.model }, prompt);
    return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_tokens_details: { cached_tokens: cached } };
  })();
  const chunks = async function* () {
    // Always release the miner stream (its slot and queued chunks), however the reader stops.
    try {
      yield* head;
      while (true) { const n = await iterator.next(); if (n.done) return; yield n.value; }
    } finally { await iterator.return?.(undefined); }
  };
  const headers = { 'x-kitani-job': jobId, ...(provisional?{'x-kitani-verification':'unverified'}:{}), 'x-kitani-tier': tier, ...(zdr?{'x-kitani-zdr':'true'}:{}) };

  if (body.stream) {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let finishReason: string | null = null;
        try {
          for await (const raw of chunks()) {
            const choice = minerChoice(raw, tools);
            observe(choice); cachedFrom(raw); counter.addChoice(choice);
            observedCount=undefined;
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            if (choice) controller.enqueue(encodeEvent(clean(choice, jobId, body.model, wantLogprobs)));
          }
        } catch { /* miner failed mid-stream: api2 bills what was delivered */ }
        try {
          const usage = await finish();
          // api2 bills from this usage chunk; always sent, whatever the customer asked for.
          controller.enqueue(encodeEvent({ id: jobId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model,
            choices: finishReason ? [] : [{ index: 0, delta: {}, finish_reason: 'length' }], usage }));
          controller.enqueue(DONE);
        } catch {}
        controller.close();
      },
      async cancel() { abort.abort(); await iterator.return?.(undefined); await finish().catch(() => {}); },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...headers } });
  }

  let content = '', reasoning = '', refusal = '', reasoningField = 'reasoning_content', finish_reason: string | null = null;
  const toolCalls = new Map<number, { id?: string; type: 'function'; function: { name: string; arguments: string } }>();
  try {
    for await (const raw of chunks()) {
      // Everything billed is assembled here: the same canonical choice, field for field.
      const choice = minerChoice(raw, tools);
      observe(choice); cachedFrom(raw); counter.addChoice(choice);
      if (!choice) continue;
      const delta = choice.delta;
      if (delta.content) content += delta.content;
      // vLLM 0.27 streams thinking as `reasoning`, older servers as `reasoning_content`: keep whichever arrived.
      if (delta.reasoning) { reasoning += delta.reasoning; reasoningField = 'reasoning'; }
      if (delta.reasoning_content) reasoning += delta.reasoning_content;
      if (delta.refusal) refusal += delta.refusal;
      for (const t of delta.tool_calls ?? []) {
        let call = toolCalls.get(t.index);
        if (!call) toolCalls.set(t.index, call = { type: 'function', function: { name: '', arguments: '' } });
        if (t.id) call.id = t.id;
        call.function.name += t.function.name ?? '';
        call.function.arguments += t.function.arguments ?? '';
      }
      if (choice.finish_reason) finish_reason = choice.finish_reason;
    }
  } catch {}
  const usage = await finish();
  const message: any = { role: 'assistant', content };
  if (reasoning) message[reasoningField] = reasoning;
  if (refusal) message.refusal = refusal;
  if (toolCalls.size) message.tool_calls = [...toolCalls].sort(([a], [b]) => a - b).map(([, call]) => call);
  return Response.json({ id: jobId, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model,
    choices: [{ index: 0, message, finish_reason: finish_reason ?? 'stop' }], usage }, { headers });
}

const boards = new WeakMap<AppDeps, { at: number; value: Promise<unknown> }>();
/**
 * Public leaderboard: miners online now, requests each served this epoch, and the last closed epoch's
 * weights and uptime. Revenue is not shown. Hotkeys and weights are public on chain anyway; cached 30 s.
 */
export function leaderboard(deps: AppDeps) {
  const cached = boards.get(deps);
  if (cached && Date.now() - cached.at < 30_000) return cached.value;
  const value = (async () => {
    const [live, last, uids] = await Promise.all([
      deps.epochs.currentServed(), deps.epochs.lastSigned().catch(() => null),
      deps.minerUids?.().catch(() => undefined),
    ]);
    const closed = last ? JSON.parse(last.payload) as { epoch: number;
      version_policy?: {minimum:string;outdated_factor:number;rollout?:unknown}; weights: { hotkey: string; weight: number }[];
      stats: Record<string, { uptime: number; usd: number; gated: boolean }> } : null;
    const online = new Map(deps.hub.miners().map(m => [m.hotkey, m]));
    const connections = deps.hub.deepSeekConnections();
    const pilots = new Map(connections.filter(c=>c.status==='hardware_verified').map(c=>[c.hotkey,c]));
    const served = new Map<string, { requests: number; usd: number }>(live.miners.map((m: { hotkey: string; requests: number; usd: number }) => [m.hotkey, m]));
    const weight = new Map((closed?.weights ?? []).map(w => [w.hotkey, w.weight]));
    const hotkeys = new Set([...online.keys(), ...pilots.keys(), ...served.keys(), ...Object.keys(closed?.stats ?? {})]);
    const miners = [...hotkeys].map(hotkey => {
      const o = online.get(hotkey), s = served.get(hotkey), st = closed?.stats[hotkey];
      return { hotkey, uid: uids?.[hotkey] ?? null, online: !!o || pilots.has(hotkey), miner_version: o?.version ?? null, draining: o?.draining ?? false, tier: o?.tier ?? null, models: o?.models ?? (pilots.has(hotkey)?[pilots.get(hotkey)!.model]:[]), online_since: o?.since ?? null,
        epoch_requests: s?.requests ?? 0, gpu: o?.gpu ?? null, slots: o?.slots ?? {}, dispatch_qualification: o?.dispatch_qualification ?? {},
        last_weight: weight.get(hotkey) ?? 0, last_uptime: st?.uptime ?? null, last_gated: st?.gated ?? null,
        ...(deps.rostersV2 ? { v2: deps.rostersV2.brief(hotkey) } : {}) };
    }).sort((a, b) => b.last_weight - a.last_weight || b.epoch_requests - a.epoch_requests || a.hotkey.localeCompare(b.hotkey));
    return { connections, deepseek_launch: deps.rostersV2?.deepSeekLaunch(), updated: Date.now(), recommended_miner_version: RECOMMENDED_MINER_VERSION,
      version_policy: deps.epochs.versionPolicy ? { from_epoch: deps.epochs.versionPolicy.from, minimum: closed?.version_policy?.minimum ?? MINIMUM_REWARD_VERSION,
        outdated_factor: closed?.version_policy?.outdated_factor ?? OUTDATED_FACTOR, rollout:closed?.version_policy?.rollout } : null,
      epoch: { current: live.epoch, started: live.started, ends: live.ends, last_closed: closed?.epoch ?? null }, miners };
  })();
  boards.set(deps, { at: Date.now(), value });
  value.catch(() => boards.delete(deps));
  return value;
}

/** Bun server: HTTP API plus the miner websocket. */
export function serve(deps: AppDeps, port: number) {
  if (deps.supportToken && (deps.supportToken.length<32 || [deps.internalKey,deps.metricsToken].includes(deps.supportToken))) throw Error("Invalid support-only credential");
  if (deps.supportToken) deps.supportWindow = {since:new Date().toISOString(), zdrPicks:0,overflow:false,pairs:new Map()};
  const sockets = new WeakMap<ServerWebSocket<{ ip: string }>, Socket>();
  const adapt = (ws: ServerWebSocket<{ ip: string }>) => {
    let s = sockets.get(ws);
    if (!s) { s = { send: d => ws.send(d), close: (c, r) => ws.close(c, r) }; sockets.set(ws, s); }
    return s;
  };
  let demandCache: { until: number; result: ReturnType<Epochs["modelDemand"]> } | undefined;
  const respond = async (request: Request, server: Server<{ ip: string }>): Promise<Response> => {
      const url = new URL(request.url);
      try {
        if (url.pathname === '/v1/subnet/miner') {
          const ip = clientIp(request, server.requestIP(request)?.address ?? '', !!deps.trustProxy);
          if (deps.draining) return new Response('draining', { status: 503 });
          if (deps.limits && !deps.limits.handshakes.take(ip)) return new Response('Too many connections', { status: 429 });
          if (server.upgrade(request, { data: { ip } })) return undefined as unknown as Response;
          return new Response('Expected websocket', { status: 426 });
        }
        if(url.pathname==='/internal/vision'&&request.method==='GET'){
          const token=request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
          if(!deps.internalKey||!token||!sameKey(token,deps.internalKey))return new Response(null,{status:404});
          const approved=await deps.zdrPolicy?.approvedHotkeys(h=>deps.hub.sessionOwner(h),true).catch(()=>undefined);
          const rows=[...grids.keys()].map(model=>{
            const ready=deps.hub.hotkeys().filter(h=>deps.hub.visionReady(h,model));
            return {model,count:ready.length,zdr:ready.filter(k=>approved?.has(k)).length};
          });
          return Response.json(deps.draining?[]:rows,{headers:{'cache-control':'no-store'}});
        }
        if (url.pathname === '/health') return Response.json({ ok: !deps.draining, miners: deps.hub.hotkeys().length }, { status: deps.draining ? 503 : 200 });
        if (url.pathname === '/support/miner' && request.method === 'GET') {
          const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
          if (!deps.supportToken || !token || !sameKey(token,deps.supportToken)) return new Response(null,{status:404});
          const hotkey=url.searchParams.get('hotkey') ?? '';
          if (!/^[1-9A-HJ-NP-Za-km-z]{48}$/.test(hotkey)) return new Response(null,{status:400});
          const miner = deps.hub.supportState(hotkey);
          // Offline keys may have a valid consent. Connected keys must also belong to the owner at admission.
          const allowed = await deps.zdrPolicy?.approvedHotkeys(miner ? h => deps.hub.sessionOwner(h) : undefined).catch(() => null);
          return Response.json({observed_at:new Date().toISOString(),draining:!!deps.draining,
            flag:allowed?.has(hotkey) ?? null,miner,window:deps.supportWindow && {since:deps.supportWindow.since,zdrPicks:deps.supportWindow.zdrPicks,
              pair:deps.supportWindow.pairs.get(hotkey+'|'+url.searchParams.get('model')) ??
                (deps.supportWindow.overflow?null:{eligible:0,picked:0,served:0})}},{headers:{'cache-control':'no-store'}});
        }
        if (url.pathname === '/metrics' && request.method === 'GET') {
          if (!deps.metrics || !deps.metricsToken || request.headers.get('authorization') !== `Bearer ${deps.metricsToken}`)
            return new Response('Not found', { status: 404 });
          return new Response(deps.metrics.render(), { headers: { 'content-type': 'text/plain; version=0.0.4' } });
        }
        if (url.pathname.startsWith('/v1/subnet/hardware')) {
          const ip = clientIp(request, server.requestIP(request)?.address ?? '', !!deps.trustProxy);
          return (await hardwareRoutes(request, url, { ...deps.hardware, connection: key=>deps.hub.deepSeekStatus(key), allow: () => !deps.limits || deps.limits.handshakes.take(ip) }))!;
        }
        if (url.pathname === '/v1/subnet/epochs/latest' && request.method === 'GET') return Response.json(await deps.epochs.latest());
        if (url.pathname === '/v1/subnet/leaderboard' && request.method === 'GET' && url.searchParams.get('view') === 'capacity')
          return Response.json((url.searchParams.has('hotkey')
            ? (deps.rostersV2 ?? deps.paidRosters)?.lookup((url.searchParams.get('hotkey')??'').slice(0,64))
            : deps.rostersV2 ? {...deps.rostersV2.view(), v1: deps.paidRosters?.view() ?? null} : deps.paidRosters?.view()) ?? {policy:'off'}, {headers:{'cache-control':'no-store'}});
        if (url.pathname === '/v1/subnet/economics' && request.method === 'GET') {
          const economics = deps.rostersV2?.economics();
          return economics ? Response.json(economics, { headers: { 'cache-control': 'public, max-age=60' } })
            : deps.rostersV2 ? Response.json({error: 'Waiting for a miner pool quote.'}, {status: 503, headers: {'cache-control': 'no-store'}})
            : Response.json({ error: 'Economics are published once the v2 roster is configured.' }, { status: 404, headers: { 'cache-control': 'no-store' } });
        }
        if (url.pathname === '/v1/subnet/leaderboard' && request.method === 'GET' && url.searchParams.get('view') === 'demand') {
          const now = Date.now();
          if (!demandCache || now >= demandCache.until) {
            demandCache = { until: (Math.floor(now / 3_600_000) + 1) * 3_600_000, result: deps.epochs.modelDemand() };
          }
          try {
            return Response.json(await demandCache.result, { headers: { 'cache-control': 'public, max-age=60' } });
          } catch {
            demandCache.until = Math.min(demandCache.until, now + 10_000);
            return Response.json({ error: 'Demand unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } });
          }
        }
        if (url.pathname === '/v1/subnet/leaderboard' && request.method === 'GET')
          return Response.json(await leaderboard(deps), { headers: { 'cache-control': 'public, max-age=30' } });
        // Customers use api.kitani.ai; only api2 calls this, with the internal key.
        if (url.pathname === '/internal/v1/free/moderations' && request.method === 'POST') {
          const token = request.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
          if (!deps.internalKey || !token || !sameKey(token, deps.internalKey)) throw new ApiError(401, 'Unauthorized.');
          const {input} = await request.json() as {input?: unknown};
          if (!Array.isArray(input) || !input.length || input.length > 8 ||
              input.some(text => typeof text !== 'string' || text.length > 6000)) throw new ApiError(422, 'Invalid moderation batch.');
          if (!deps.moderateFreeBatch) throw new ApiError(503, 'Moderation unavailable.');
          let blocked:boolean[];
          try { blocked=await deps.moderateFreeBatch(input,request.signal); }
          catch(error){
            skipOutage(deps,request.signal,'text',error);
            return Response.json({blocked:input.map(()=>false),skipped:true},{headers:{'cache-control':'no-store'}});
          }
          return Response.json({blocked}, {headers:{'cache-control':'no-store'}});
        }
        if (url.pathname === '/internal/v1/free/chat/completions' && request.method === 'POST') return await chat(deps, request, false, true);
        if (url.pathname === '/internal/v1/free/zdr/chat/completions' && request.method === 'POST') return await chat(deps, request, true, true);
        if (url.pathname === '/internal/v1/zdr/chat/completions' && request.method === 'POST') return await chat(deps, request, true);
        if (url.pathname === '/internal/v1/chat/completions' && request.method === 'POST') return await chat(deps, request);
        if (url.pathname === '/internal/v1/models' && request.method === 'GET') {
          const token = request.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
          if (!deps.internalKey || !token || !sameKey(token, deps.internalKey)) throw new ApiError(401, 'Unauthorized.', 'authentication_error');
          const priv = new Set(deps.hub.models(PRIVATE)), open = new Set(deps.hub.models(OPEN));
          return Response.json({ object: 'list', data: deps.hub.models(ALL).map(id => ({ id, object: 'model', owned_by: 'kitani-subnet',
            tiers: [...(priv.has(id) ? ['private'] : []), ...(open.has(id) ? ['open'] : [])] })) });
        }
        return Response.json({ error: { message: 'Not found', type: 'not_found' } }, { status: 404 });
      } catch (error) {
        if (!(error instanceof ApiError)) console.error(error);
        return publicError(error);
      }
  };
  return Bun.serve({
    port,
    maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(request: Request, server: Server<{ ip: string }>) {
      const response = await respond(request, server);
      if (response && ['/internal/v1/chat/completions','/internal/v1/zdr/chat/completions'].includes(new URL(request.url).pathname))
        deps.metrics?.inc('kitani_subnet_requests_total', { status: String(response.status) });
      return response;
    },
    websocket: {
      maxPayloadLength: 4_000_000,
      idleTimeout: 120,
      open(ws) { deps.hub.open(adapt(ws), ws.data?.ip || ws.remoteAddress); },
      message(ws, message) { void deps.hub.message(adapt(ws), typeof message === 'string' ? message : message.toString()).catch(console.error); },
      close(ws) { deps.hub.close(adapt(ws)); },
    },
  });
}
