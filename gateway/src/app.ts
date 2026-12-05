import { RECOMMENDED_MINER_VERSION } from './identity';
import type {ZdrPolicy} from './zdr';
import type { Server, ServerWebSocket } from 'bun';
import { validateChat, type ChatRequest } from './lib/chat';
import { estimatePrompt, estimateTokens, OutputCounter, promptBand } from './lib/tokens';
import { encodeEvent, DONE } from './lib/sse';
import { ApiError, publicError } from './lib/errors';
import type { ContextLimits } from './context';
import { ALL, OPEN, PRIVATE, type Hub, type Socket } from './hub';
import type { Epochs } from './scoring';
import type { SpotChecker } from './spot';
import { minerRequest, positionsFromChunks, type Position } from './verify';
import type { RateLimiter } from './limits';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Metrics } from './metrics';

const MAX_OUTPUT = 32_768;
const DEFAULT_OUTPUT = 4_096;

export interface AppDeps {
  supportToken?: string;
  supportWindow?: { since: string; zdrPicks: number; overflow:boolean; pairs:Map<string,{eligible:number;picked:number;served:number}> };
  zdrPolicy?: ZdrPolicy;
  minerUids?: () => Promise<Record<string, number>>;
  context: ContextLimits; hub: Hub; epochs: Epochs; spot?: SpotChecker;
  limits?: { handshakes: RateLimiter };
  /** Shared secret api2 presents on /internal/*; unset = no traffic is accepted. */
  internalKey?: string;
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
  private text = new OutputCounter();
  private positions = 0;
  constructor(private tokenizer?: { count(text: string): number }) {}
  add(chunk: any) {
    const choices = Array.isArray(chunk?.choices) ? chunk.choices : [];
    // One generated sequence (n = 1): only choice 0's logprobs count.
    const lp = choices[0]?.logprobs?.content;
    if (Array.isArray(lp)) this.positions += lp.length;
    this.text.add(choices);
  }
  /** Tokens in the delivered text. */
  delivered() { return this.tokenizer ? this.tokenizer.count(this.text.delivered()) : this.text.count(); }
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
    return d >= 8 && this.positions < d * 0.5;
  }
  source() {
    if (this.positions === 0) return 'text';
    return this.positions <= this.allowance(this.delivered()) ? 'logprobs' : 'capped';
  }
}

/** Copy a miner chunk for api2: its job id, no miner-reported usage, no miner fields, and
 *  only the logprobs the customer asked for (the gateway always requests them, for spot checks). */
function clean(chunk: any, id: string, model: string, logprobs: number | null) {
  const choices = (Array.isArray(chunk?.choices) ? chunk.choices : []).map((c: any) => {
    if (!c || typeof c !== 'object') return c;
    const { logprobs: lp, ...rest } = c;
    if (logprobs === null || !lp) return rest;
    return { ...rest, logprobs: { ...lp, content: Array.isArray(lp.content)
      ? lp.content.map((p: any) => ({ ...p, top_logprobs: Array.isArray(p?.top_logprobs) ? p.top_logprobs.slice(0, logprobs) : [] })) : lp.content } };
  });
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
function affinityKey(body: any): string | undefined {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const end = msgs.findIndex((m: any) => m?.role === 'user');
  if (end < 0) return undefined;
  return createHash('sha256').update(JSON.stringify([body.model, body.tools ?? null, msgs.slice(0, end + 1)])).digest('base64url');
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
export async function chat(deps: AppDeps, request: Request, zdr=false): Promise<Response> {
  const started = performance.now();
  const token = request.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!deps.internalKey || !token || !sameKey(token, deps.internalKey)) throw new ApiError(401, 'Unauthorized.', 'authentication_error');
  if (deps.draining) throw unavailable('Gateway is restarting.');
  const jobId = request.headers.get('x-kitani-job-id') ?? '';
  if (!JOB_ID.test(jobId)) throw new ApiError(422, 'x-kitani-job-id is required.');
  let body: ChatRequest;
  try { body = validateChat(await request.json()); } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError(422, 'Invalid JSON body.'); }
  const tiers = tiersFor(request, zdr?'open':deps.defaultTier);
  // `X-Kitani-Routing: ttft` (api2's ttft-first mode): prefer the miner with the lowest measured time to first token.
  const fastest = request.headers.get('x-kitani-routing')?.trim().toLowerCase() === 'ttft';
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
  const pick = async (exclude?: ReadonlySet<string>) => {
    let allowed: Set<string>|undefined;
    if(zdr){
      // Missing policy/database errors fail closed before sending any prompt.
      if(!deps.zdrPolicy)throw unavailable('ZDR routing is unavailable.');
      try {allowed=new Set(await deps.zdrPolicy.approvedHotkeys());}
      catch {throw unavailable('ZDR approvals are unavailable.');}
      for(const hotkey of deps.hub.hotkeys())if(deps.hub.teeVerified(hotkey))allowed.add(hotkey);
    }
    return deps.hub.pick(body.model,tiers,exclude,allowed,affinityKey(body),fastest,window && !exclude ? hot=>count(hot,'eligible') : undefined);
  };
  if (!deps.hub.models(tiers).includes(body.model)) throw unavailable(`No subnet miner serves ${body.model}.`);
  if (Number(body.n ?? 1) !== 1) throw new ApiError(422, 'n must be 1.');
  const explicit = body.max_tokens !== undefined || body.max_completion_tokens !== undefined;
  let maxOutput = Math.min(Number(body.max_tokens ?? body.max_completion_tokens ?? DEFAULT_OUTPUT), MAX_OUTPUT);
  // Prompt tokens: the model's tokenizer when the gateway has it (byte estimates are far off for digits,
  // code and CJK), refined at the end by the miner's exact count within this band.
  const tk = deps.tokenizers?.get(body.model);
  const band = tk ? promptBand(body, tk) : undefined;
  const inputTokens = band ? Math.ceil((band.floor + band.ceiling) / 2) : estimatePrompt(body);
  const reservedHeader = Number(request.headers.get('x-kitani-input-reserved'));
  const reservedInput = Number.isSafeInteger(reservedHeader) && reservedHeader > 0 ? reservedHeader : estimatePrompt(body);
  try { maxOutput = await deps.context.checkContext(body.model, inputTokens, maxOutput, explicit); }
  catch { throw unavailable('Request does not fit the subnet context window.'); }
  if (zdr && deps.supportWindow) deps.supportWindow.zdrPicks++;
  const picked = await pick();
  if (picked) count(picked,'picked');
  if (!picked) throw unavailable(zdr?'No approved ZDR subnet miner is free.':'No subnet miner is free.');

  const wantLogprobs = body.logprobs === true ? Math.min(Math.max(Number(body.top_logprobs ?? 0), 0), 20) : null;
  const upstream = minerRequest(body, maxOutput, Math.max(5, wantLogprobs ?? 0));
  const positions: Position[] = [];
  const observe = (raw: unknown) => { if (positions.length < SPOT_POSITIONS) positions.push(...positionsFromChunks([raw]).slice(0, SPOT_POSITIONS - positions.length)); };
  const abort = new AbortController();
  request.signal.addEventListener('abort', () => abort.abort(), { once: true });
  const counter = new TokenCounter(tk);
  const sampleDecode = tk && Math.random() < 0.25 ? {
    firstTokens: (chunk: unknown) => { const first = new TokenCounter(tk); first.add(chunk); return first.delivered(); },
    delivered: () => counter.delivered(),
  } : {};

  // Wait for the first chunk: a dead miner is then a clean 429 and api2 serves the request elsewhere.
  // The picked miner can fail before its first token: try up to two others.
  let hotkey: string | null = picked, iterator!: AsyncIterator<unknown>, first!: IteratorResult<unknown>, served = false, tier = deps.hub.tierOf(picked) ?? 'private';
  const tried = new Set<string>();
  for (let attempt = 0; attempt < 3 && hotkey && !abort.signal.aborted; attempt++) {
    tried.add(hotkey); tier = deps.hub.tierOf(hotkey) ?? tier;
    try {
      iterator = deps.hub.serve(hotkey, upstream, abort.signal, {...sampleDecode, promptTokens:inputTokens,
        draining:()=>!!deps.draining, first:()=>deps.metrics?.observe('kitani_subnet_ttft_seconds', (performance.now()-started)/1000,{tier})})[Symbol.asyncIterator]();
      first = await iterator.next(); served = true;
      break;
    } catch {
      deps.metrics?.inc('kitani_subnet_miner_failures_total', { tier: deps.hub.tierOf(hotkey) ?? 'gone' });
      hotkey = await pick(tried);
    }
  }
  if (!served || !hotkey) throw unavailable('Subnet miners did not respond.');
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
    await deps.epochs.recordServed(jobId, minerHotkey, body.model).catch(e => console.error('record served', e));
    if (counter.missingLogprobs()) {
      // A real model server always sends the logprobs it was asked for: this miner is dodging spot checks.
      deps.metrics?.inc('kitani_subnet_missing_logprobs_total', { tier });
      await deps.epochs.recordCheck(minerHotkey, 'spot', false, body.model, 'missing_logprobs').catch(e => console.error('record check', e));
      deps.hub.penalize(minerHotkey, body.model, 'missing_logprobs');
    } else if(!zdr) deps.spot?.maybe(body.model, upstream, minerHotkey, tier, positions);
    // ZDR conversations are never retained for or replayed to spot verifiers/reference workers.
    deps.metrics?.inc('kitani_subnet_completion_tokens_total', { tier }, completion);
    // Never bill above the input api2 reserved for this job (its settlement refuses more); api2 sends that
    // number, and older api2 builds reserved the byte estimate.
    const exact = band ? Math.min(Math.max(minerPrompt ?? inputTokens, band.floor), band.ceiling) : inputTokens;
    const prompt = Math.max(1, Math.min(exact, reservedInput));
    const cached = zdr ? 0 : Math.min(minerCached, prompt);
    deps.metrics?.inc('kitani_subnet_cached_tokens_total', { tier, model: body.model }, cached);
    deps.metrics?.inc('kitani_subnet_prompt_tokens_total', { tier, model: body.model }, prompt);
    return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_tokens_details: { cached_tokens: cached } };
  })();
  const chunks = async function* () {
    if (!first.done) yield first.value;
    while (true) { const n = await iterator.next(); if (n.done) return; yield n.value; }
  };
  const headers = { 'x-kitani-job': jobId, 'x-kitani-tier': tier, ...(zdr?{'x-kitani-zdr':'true'}:{}) };

  if (body.stream) {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let finishReason: string | null = null;
        try {
          for await (const raw of chunks()) {
            observe(raw); cachedFrom(raw); counter.add(raw); const c = clean(raw, jobId, body.model, wantLogprobs);
            for (const ch of c.choices) if (ch?.finish_reason) finishReason = ch.finish_reason;
            if (c.choices.length) controller.enqueue(encodeEvent(c));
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

  let content = '', reasoning = '', reasoningField = 'reasoning_content', finish_reason: string | null = null;
  const toolCalls: any[] = [];
  try {
    for await (const raw of chunks()) {
      observe(raw); cachedFrom(raw); counter.add(raw); const c = clean(raw, jobId, body.model, wantLogprobs);
      const choice = c.choices[0], delta = choice?.delta ?? {};
      if (typeof delta.content === 'string') content += delta.content;
      // vLLM 0.27 streams thinking as `reasoning`, older servers as `reasoning_content`: keep whichever arrived.
      if (typeof delta.reasoning === 'string') { reasoning += delta.reasoning; reasoningField = 'reasoning'; }
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
      if (Array.isArray(delta.tool_calls)) for (const t of delta.tool_calls) {
        const i = t.index ?? 0; toolCalls[i] ??= { id: t.id, type: 'function', function: { name: '', arguments: '' } };
        if (t.id) toolCalls[i].id = t.id;
        if (t.function?.name) toolCalls[i].function.name += t.function.name;
        if (t.function?.arguments) toolCalls[i].function.arguments += t.function.arguments;
      }
      if (choice?.finish_reason) finish_reason = choice.finish_reason;
    }
  } catch {}
  const usage = await finish();
  const message: any = { role: 'assistant', content };
  if (reasoning) message[reasoningField] = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls.filter(Boolean);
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
      deps.epochs.currentServed(), deps.epochs.latest().catch(() => null),
      deps.minerUids?.().catch(() => undefined),
    ]);
    const closed = last ? JSON.parse(last.payload) as { epoch: number; weights: { hotkey: string; weight: number }[];
      stats: Record<string, { uptime: number; usd: number; gated: boolean }> } : null;
    const online = new Map(deps.hub.miners().map(m => [m.hotkey, m]));
    const served = new Map<string, { requests: number; usd: number }>(live.miners.map((m: { hotkey: string; requests: number; usd: number }) => [m.hotkey, m]));
    const weight = new Map((closed?.weights ?? []).map(w => [w.hotkey, w.weight]));
    const hotkeys = new Set([...online.keys(), ...served.keys(), ...Object.keys(closed?.stats ?? {})]);
    const miners = [...hotkeys].map(hotkey => {
      const o = online.get(hotkey), s = served.get(hotkey), st = closed?.stats[hotkey];
      return { hotkey, uid: uids?.[hotkey] ?? null, online: !!o, miner_version: o?.version ?? null, draining: o?.draining ?? false, tier: o?.tier ?? null, models: o?.models ?? [], online_since: o?.since ?? null,
        epoch_requests: s?.requests ?? 0, gpu: o?.gpu ?? null, slots: o?.slots ?? {},
        last_weight: weight.get(hotkey) ?? 0, last_uptime: st?.uptime ?? null, last_gated: st?.gated ?? null };
    }).sort((a, b) => b.last_weight - a.last_weight || b.epoch_requests - a.epoch_requests || a.hotkey.localeCompare(b.hotkey));
    return { updated: Date.now(), recommended_miner_version: RECOMMENDED_MINER_VERSION,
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
        if (url.pathname === '/health') return Response.json({ ok: !deps.draining, miners: deps.hub.hotkeys().length }, { status: deps.draining ? 503 : 200 });
        if (url.pathname === '/support/miner' && request.method === 'GET') {
          const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
          if (!deps.supportToken || !token || !sameKey(token,deps.supportToken)) return new Response(null,{status:404});
          const hotkey=url.searchParams.get('hotkey') ?? '';
          if (!/^[1-9A-HJ-NP-Za-km-z]{48}$/.test(hotkey)) return new Response(null,{status:400});
          return Response.json({observed_at:new Date().toISOString(),draining:!!deps.draining,
            flag:deps.zdrPolicy?(await deps.zdrPolicy.approvedHotkeys()).has(hotkey):null,miner:deps.hub.supportState(hotkey),window:deps.supportWindow && {since:deps.supportWindow.since,zdrPicks:deps.supportWindow.zdrPicks,
              pair:deps.supportWindow.pairs.get(hotkey+'|'+url.searchParams.get('model')) ??
                (deps.supportWindow.overflow?null:{eligible:0,picked:0,served:0})}},{headers:{'cache-control':'no-store'}});
        }
        if (url.pathname === '/metrics' && request.method === 'GET') {
          if (!deps.metrics || !deps.metricsToken || request.headers.get('authorization') !== `Bearer ${deps.metricsToken}`)
            return new Response('Not found', { status: 404 });
          return new Response(deps.metrics.render(), { headers: { 'content-type': 'text/plain; version=0.0.4' } });
        }
        if (url.pathname === '/v1/subnet/epochs/latest' && request.method === 'GET') return Response.json(await deps.epochs.latest());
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
