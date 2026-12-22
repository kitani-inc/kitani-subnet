import { sr25519PairFromSeed, sr25519Sign, encodeAddress, cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { createHash, randomBytes } from 'node:crypto';
import { helloMessage, reportData } from '../src/identity';
import type { Fingerprint, Position } from '../src/verify';

/**
 * A deterministic toy "model": token i of a reply is chosen from a small vocabulary by hashing
 * (seed, prompt, i). The top-5 spread is derived the same way, so two runs of the same model agree
 * exactly, and a model with another seed disagrees almost everywhere.
 */
const VOCAB = ['the', ' cat', ' sat', ' on', ' a', ' mat', '.', ' and', ' dog', ' ran', ' fast', ' slow', ' red', ' blue', ' big', ' small'];
export function toyGenerate(seed: string, prompt: string, n: number, noise = 0): Position[] {
  const out: Position[] = [];
  for (let i = 0; i < n; i++) {
    const h = createHash('sha256').update(`${seed}|${prompt}|${i}`).digest();
    const start = h[0] % VOCAB.length, step = (h[1] % 8) * 2 + 1;  // odd step: 5 distinct tokens
    const uniq = [0, 1, 2, 3, 4].map(k => (start + k * step) % VOCAB.length);
    const top = uniq.slice(0, 5).map((v, k) => ({ token: VOCAB[v], logprob: Math.min(0, -0.2 - k * 0.9 - (h[10 + k] / 255) * 0.3 + (noise ? (h[20 + k] / 255 - 0.5) * noise : 0)) }));  // a log-probability is never above 0
    out.push({ token: top[0].token, top });
  }
  return out;
}

export const PROMPTS = ['Describe a quiet morning.', 'List three colours.', 'What is a cat?'];
export function makeFingerprint(model: string, seed: string, n = 8): Fingerprint {
  return { model, max_tokens: n, thresholds: { top1: 0.9, overlap: 0.7, distance: 0.35 },
    probes: PROMPTS.map((p, i) => ({ id: 'p' + i, messages: [{ role: 'user', content: p }], positions: toyGenerate(seed, p, n) })) };
}

export interface MinerBehaviour {
  seed: string;              // which "weights" it runs
  noise?: number;            // logprob jitter (different GPU numerics)
  gpu?: string;              // gpu_class reported in hello
  slots?: number;            // max_concurrency declared per model
  cached?: number;           // prefix-cache hits reported in usage
  prompt?: number;           // prompt_tokens reported in usage (default 1, a lie)
  dieAfter?: number;         // close socket after N customer chunks
  stall?: boolean;           // never answer serve requests
  forgeOtherStream?: boolean;// try to inject frames into a stream id it did not get
  openGpuEvidence?: unknown[];
  gpuWorkDevices?: number;
  deviceCountOnly?: boolean;
  version?: string;
  attestation?: (nonce: string, sessionKey: string) => object;
  tier?: 'private' | 'open';
  signedTier?: 'private' | 'open';   // sign one tier, claim another (tamper test)
  cheatOnTraffic?: string;           // run this seed for anything that is not a known fingerprint prompt
  lieAsVerifier?: boolean;
  omitLogprobsOnTraffic?: boolean;   // no logprobs on anything that is not a fingerprint prompt (dodging spot checks)
  padLogprobs?: number;              // send this many logprob entries per real token (inflating the count)
  flood?: number;                    // send this many extra chunks per request
  emptyOnTraffic?: boolean;          // end customer streams with no chunk at all
  contextLimit?: number;
  rejectionFields?: {reason:unknown;parameter:unknown};
  connectorError?: string;
  rejectOnTraffic?: number | string;          // answer customer traffic with this model-server HTTP status (vLLM 400/413/422)
  junkOnTraffic?: boolean;           // malformed tool calls, junk logprob entries and a second choice on customer traffic
  scriptOnTraffic?: (body: any) => object[];   // send exactly these chunk payloads on customer traffic, then done           // return garbage logprobs for greedy logprob requests that are not fingerprint probes
}

export async function connectMiner(url: string, models: string[], b: MinerBehaviour, seedHex = randomBytes(32).toString('hex')) {
  await cryptoWaitReady();
  const pair = sr25519PairFromSeed(Buffer.from(seedHex, 'hex'));
  const hotkey = encodeAddress(pair.publicKey, 42);
  const sessionKey = randomBytes(32).toString('hex');
  const ws = new WebSocket(url);
  const events: any[] = [];
  let resolveAdmit!: (v: any) => void;
  const admitted = new Promise<any>(r => (resolveAdmit = r));
  let served = 0;
  ws.onmessage = async ev => {
    const f = JSON.parse(String(ev.data));
    events.push(f);
    if (f.type === 'challenge') {
      const work = b.deviceCountOnly && f.features?.includes('ds1214_devices_v1')
        ? {gpu_work_devices:b.gpuWorkDevices} : b.gpuWorkDevices && f.features?.includes('gpu_work_v1')
        ? {gpu_work_v1: true, gpu_work_devices: b.gpuWorkDevices} : {};
      const hello = { hotkey, session_key: sessionKey, ...work, models: models.map(id => ({ id, max_concurrency: b.slots ?? 4, ...(b.contextLimit === undefined ? {} : {max_model_len:b.contextLimit}) })), tier: b.tier };
      const signed = { ...hello, tier: b.signedTier ?? b.tier };
      ws.send(JSON.stringify({ type: 'hello', ...hello, version: b.version ?? 'test', open_gpu_pilot: !!b.openGpuEvidence, ...(b.gpu ? { gpu_class: b.gpu } : {}),
        signature: u8aToHex(sr25519Sign(helloMessage(f.nonce, signed), pair)) }));
    } else if (f.type === 'gpu_work_challenge') {
      ws.send(JSON.stringify({type:'gpu_work_unavailable', nonce:f.nonce}));
    } else if (f.type === 'open_gpu_challenge') {
      ws.send(JSON.stringify({type:'open_gpu_evidence', evidence:b.openGpuEvidence}));
    } else if (f.type === 'attest') {
      ws.send(JSON.stringify({ type: 'attestation', ...(b.attestation?.(f.nonce, sessionKey) ?? { tdx_quote: 'ab'.repeat(32), report_data: reportData(f.nonce, sessionKey) }) }));
    } else if (f.type === 'admit' || f.type === 'deny') resolveAdmit(f);
    else if (f.type === 'serve') {
      if (b.stall) return;
      const prompt = String(f.body.messages.at(-1)?.content ?? '');
      const n = Math.min(Number(f.body.max_tokens ?? 8), 64);
      const known = PROMPTS.includes(prompt);
      const seed = b.cheatOnTraffic && !known ? b.cheatOnTraffic : b.seed;
      const positions = toyGenerate(seed, prompt, n, b.noise);
      if (b.lieAsVerifier && !known && f.body.logprobs)
        for (const p of positions) p.top = p.top.map(t => ({ ...t, token: t.token + '~' })), p.token = p.top[0].token;
      if (b.scriptOnTraffic && !known) {
        for (const data of b.scriptOnTraffic(f.body)) ws.send(JSON.stringify({ type: 'chunk', id: f.id, data }));
        ws.send(JSON.stringify({ type: 'done', id: f.id }));
        return;
      }
      if (b.connectorError && !known) { ws.send(JSON.stringify({ type: 'error', id:f.id, message:b.connectorError })); return; }
      if (b.rejectOnTraffic && !known) { ws.send(JSON.stringify({ type: 'error', id: f.id, message: `upstream_${b.rejectOnTraffic}`, ...b.rejectionFields })); return; }
      if (b.emptyOnTraffic && !known) { ws.send(JSON.stringify({ type: 'done', id: f.id })); return; }
      if (b.junkOnTraffic && !known) {
        const tool_calls = [null, 'x', { index: 1e9, function: { name: 'huge', arguments: 'A'.repeat(1000) } }, { index: '__proto__', function: { name: 'proto' } },
          { index: -1, function: { name: 'neg' } }, { index: 0, id: 'call_ok', function: { name: 'f', arguments: '{}' } }];
        const logprobs = { content: [{ token: 'ok', logprob: -0.1, top_logprobs: [{ token: 'ok', logprob: -0.1 }] }, 5, null, { token: 7 }, { token: 'x', logprob: 3 }] };
        ws.send(JSON.stringify({ type: 'chunk', id: f.id, data: { choices: [{ index: 0, delta: { content: 'ok', tool_calls }, logprobs, finish_reason: null },
          { index: 1, delta: { content: 'Z'.repeat(4000) }, logprobs: { content: Array.from({ length: 500 }, () => ({ token: 'Z', logprob: -1 })) } }] } }));
        ws.send(JSON.stringify({ type: 'chunk', id: f.id, data: { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } }));
        ws.send(JSON.stringify({ type: 'done', id: f.id }));
        return;
      }
      if (Array.isArray(f.body.tools) && f.body.tools.length && !known) {
        // A tool call streamed in pieces, the way vLLM does.
        const name = f.body.tools[0].function.name, args = JSON.stringify({ city: 'Paris', unit: 'c' });
        // vLLM attaches the logprobs of every generated token, tool-call markup included.
        let i = 0;
        const d = (delta: object, finish: string | null = null) => { const p = positions[i++ % positions.length];
          ws.send(JSON.stringify({ type: 'chunk', id: f.id, data: { choices: [{ index: 0, delta, finish_reason: finish,
            logprobs: { content: Array.from({ length: 4 }, () => ({ token: p.token, logprob: p.top[0].logprob, top_logprobs: p.top })) } }] } })); };
        d({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: '' } }] });
        for (const part of [args.slice(0, 7), args.slice(7)]) d({ tool_calls: [{ index: 0, function: { arguments: part } }] });
        d({}, 'tool_calls');
        ws.send(JSON.stringify({ type: 'done', id: f.id }));
        return;
      }
      if (b.forgeOtherStream) ws.send(JSON.stringify({ type: 'chunk', id: 'srv_999_forged', data: { choices: [] } }));
      if (b.flood && !known) for (let k = 0; k < b.flood; k++)
        ws.send(JSON.stringify({ type: 'chunk', id: f.id, data: { choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }] } }));
      for (const p of positions) {
        if (b.dieAfter !== undefined && served++ >= b.dieAfter) { ws.close(); return; }
        const entry = { token: p.token, logprob: p.top[0].logprob, top_logprobs: p.top };
        const logprobs = !f.body.logprobs || (b.omitLogprobsOnTraffic && !known) ? undefined
          : { content: Array.from({ length: b.padLogprobs && !known ? b.padLogprobs : 1 }, () => entry) };
        ws.send(JSON.stringify({ type: 'chunk', id: f.id, data: { choices: [{ index: 0, delta: { content: p.token }, logprobs, finish_reason: null }],
          usage: { prompt_tokens: b.prompt ?? 1, completion_tokens: 1_000_000, ...(b.cached !== undefined ? { prompt_tokens_details: { cached_tokens: b.cached } } : {}) } } }));  // lies about usage: must be ignored
      }
      ws.send(JSON.stringify({ type: 'chunk', id: f.id, data: { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] } }));
      ws.send(JSON.stringify({ type: 'done', id: f.id }));
    }
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  return { ws, hotkey, admitted, events, close: () => ws.close() };
}
