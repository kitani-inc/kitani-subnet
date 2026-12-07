import type { Hub } from './hub';
import type { TokenCount } from './tokenizer';
import type { AuditPair } from './capacity-audit';

type Point = { at: number; end: number };
const warmupMs = 1200, recoveryMs = 1500, minimumWindowMs = 750;
const essay = 'Write a detailed, multi-section essay about domestic cats, their behavior, senses, development, and relationship with humans. Use full paragraphs.';

// Count tokens on prefixes of the same visible response to avoid treating SSE chunks as tokens.
export function essayWindows(points: Point[], text: string, tokenizer: TokenCount,
  peerStart: number, peerFirst: number, peerLast: number, peerDone: number) {
  function window(start: number, end: number) {
    if (!points.length || end - start < minimumWindowMs || start < points[0].at || end > points[points.length-1].at) return null;
    const offset = (time: number) => {
      for (let i=points.length-1; i>=0; i--) if (points[i].at <= time) return points[i].end;
      return 0;
    };
    const tokens = tokenizer.count(text.slice(0, offset(end))) - tokenizer.count(text.slice(0, offset(start)));
    if (tokens < 0) return null;
    return {tokens, ms:end-start, tps:tokens*1000/(end-start)};
  }
  const before = window(points[0]?.at, peerStart);
  const during = window(peerFirst, peerLast);
  const after = window(peerDone, points[points.length-1]?.at);
  const measured = !!(before && during && after && before.tokens >= 8 && after.tokens >= 8);
  return {status:measured ? 'measured' : 'insufficient_overlap_or_recovery', before, during, after,
    slowdown:measured ? during!.tps <= before!.tps * 0.70 && after!.tps >= before!.tps * 0.80 : null};
}

type EssayWindow = {tokens:number; ms:number; tps:number};
export type EssayDirection = {
  target:string; peer:string; status:string; streams:number;
  before?:EssayWindow | null; during?:EssayWindow | null; after?:EssayWindow | null; slowdown?:boolean | null;
};
export type EssayResult = {profile:'cat-essay'; observed_at:string; forward:EssayDirection; reverse:EssayDirection};

export function skippedEssay(keys: [string,string], status:string): EssayResult {
  const [a,b] = keys;
  return {profile:'cat-essay', observed_at:new Date().toISOString(),
    forward:{target:a,peer:b,status,streams:0}, reverse:{target:b,peer:a,status,streams:0}};
}

export async function runEssayPair(hub: Hub, pair: AuditPair, tokenizer: TokenCount, stopping: () => boolean, signal?: AbortSignal, origin: 'operator' | 'confirmed_short_checks' = 'operator'): Promise<EssayResult> {
  const audit = new AbortController();
  const cancel = () => audit.abort('operator_cancelled');
  const [a,b] = pair.keys;
  const skipped = (status:string) => skippedEssay(pair.keys,status);
  if (stopping() || signal?.aborted) return skipped('interrupted');
  const idle = hub.reserveEssayPair(pair.keys,pair.model,audit,origin);
  if (typeof idle === 'string') return skipped(idle);
  signal?.addEventListener('abort',cancel,{once:true});
  const deadline=setTimeout(()=>audit.abort('audit_deadline'),55_000);
  try {
    // Leave streams accepted before the hold to finish. A busy pair returns to routing promptly.
    const drainUntil=performance.now()+4_000;
    while (!audit.signal.aborted && !stopping() && !idle() && performance.now()<drainUntil) await Bun.sleep(100);
    if (audit.signal.aborted || stopping()) return skipped(audit.signal.reason ?? 'interrupted');
    if (!idle()) return skipped('routes_busy');
    const forward = await measureDirection(hub,pair.model,a,b,tokenizer,stopping,audit.signal);
    const reverse = await measureDirection(hub,pair.model,b,a,tokenizer,stopping,audit.signal);
    return {profile:'cat-essay',observed_at:new Date().toISOString(),forward,reverse};
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort',cancel);
    audit.abort('audit_finished');
  }
}

async function measureDirection(hub: Hub, model: string, target: string, peer: string, tokenizer: TokenCount,
  stopping: () => boolean, audit: AbortSignal): Promise<EssayDirection> {
  const keys = [target,peer];
  if (stopping() || audit.aborted) return {target,peer,status:audit.reason ?? 'interrupted',streams:0};
  const observations = keys.map(k => hub.capacityObservation(k));
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal,audit]);
  const abort = (reason: string) => controller.abort(reason);
  const check = () => {
    if (stopping() || !observations.every(o => o?.uninterrupted())) abort('customer_or_route_interruption');
  };
  const timer = setTimeout(() => abort('probe_timeout'), 24_000);
  const guard = setInterval(check, 100);
  const points: Point[] = [];
  let streams = 0, text = '', peerStart = 0, peerFirst = 0, peerLast = 0, peerDone = 0;
  async function stream(key: string, max: number, onText: (part:string,t:number) => boolean) {
    check();
    if (signal.aborted) return;
    streams++;
    const body = {model, stream:true, max_tokens:max, temperature:0, messages:[{role:'user',content:essay}]};
    let finished = false;
    for await (const chunk of hub.serveCapacityProbe(key,body,signal,audit)) {
      const choice = (chunk as {choices?: {delta?: {content?:string}; finish_reason?:string}[]})?.choices?.[0];
      if (choice?.finish_reason === 'stop' || choice?.finish_reason === 'length') finished = true;
      const part = choice?.delta?.content;
      if (part && typeof part === 'string' && !onText(part,performance.now())) return;
    }
    if (!finished && !signal.aborted) abort('incomplete_stream');
  }
  let companion: Promise<void> | undefined;
  try {
    await stream(target, 1536, (part,t) => {
      if (text.length + part.length > 32768 || points.length >= 4096) { abort('output_limit'); return false; }
      text += part;
      points.push({at:t,end:text.length});
      if (!companion && t-points[0].at >= warmupMs) {
        peerStart = t;
        companion = stream(peer, 256, (_part,time) => { peerFirst ||= time; peerLast = time; return true; })
          .then(() => { peerDone = performance.now(); }, () => abort('peer_stream_interrupted'));
      }
      return !(peerDone && t-peerDone >= recoveryMs);
    });
    check();
    if (signal.aborted) return {target,peer,status:signal.reason,streams};
    if (!companion || !peerFirst || !peerDone) return {target,peer,status:'insufficient_overlap_or_recovery',streams};
    return {target,peer,streams,...essayWindows(points,text,tokenizer,peerStart,peerFirst,peerLast,peerDone)};
  } catch {
    return {target,peer,status:signal.reason ?? 'stream_interrupted',streams};
  } finally {
    clearTimeout(timer); clearInterval(guard);
    abort('finished');
    await companion;
  }
}
