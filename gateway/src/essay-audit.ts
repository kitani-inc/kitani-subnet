import type { Hub } from './hub';
import type { TokenCount } from './tokenizer';
import type { AuditPair } from './capacity-audit';
import { CAPACITY_PILOT_VERSION } from './gpu-work-pilot';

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

function eligibility(hub: Hub, keys: string[], model: string) {
  const peer = hub.auditPeer(keys[0]);
  if (!peer || peer !== hub.auditPeer(keys[1])) return 'offline_or_peer_group_changed';
  for (const key of keys) {
    const state = hub.supportState(key);
    if (!state?.serving || state.draining) return 'offline_or_draining';
    if (state.tier !== 'open' || state.version !== CAPACITY_PILOT_VERSION || !state.supportsServingProbe) return 'preemptible_probe_unavailable';
    const slot = state.models.find(m => m.id === model);
    if (!slot?.verified || slot.max < 2) return 'model_or_capacity_ineligible';
    if (state.models.some(m => m.active || m.holding)) return 'routes_busy';
  }
  return null;
}

export async function runEssayPair(hub: Hub, pair: AuditPair, tokenizer: TokenCount, stopping: () => boolean, signal?: AbortSignal) {
  const direction = async (target: string, peer: string) => {
    const keys = [target,peer];
    const unavailable = eligibility(hub,keys,pair.model);
    if (stopping() || signal?.aborted || unavailable) return {target,peer,status:unavailable ?? 'interrupted',streams:0};
    const observations = keys.map(k => hub.capacityObservation(k));
    const controller = new AbortController();
    const abort = (reason: string) => controller.abort(reason);
    const check = () => {
      if (stopping() || signal?.aborted || !observations.every(o => o?.uninterrupted())) abort('customer_or_route_interruption');
    };
    const timer = setTimeout(() => abort('probe_timeout'), 24_000);
    const guard = setInterval(check, 100);
    const points: Point[] = [];
    let streams = 0, text = '', peerStart = 0, peerFirst = 0, peerLast = 0, peerDone = 0;
    async function stream(key: string, max: number, onText: (part:string,t:number) => boolean) {
      check();
      if (controller.signal.aborted) return;
      streams++;
      const body = {model:pair.model, stream:true, max_tokens:max, temperature:0, messages:[{role:'user',content:essay}]};
      let finished = false;
      for await (const chunk of hub.serveCapacityProbe(key,body,controller.signal)) {
        const choice = (chunk as {choices?: {delta?: {content?:string}; finish_reason?:string}[]})?.choices?.[0];
        if (choice?.finish_reason === 'stop' || choice?.finish_reason === 'length') finished = true;
        const part = choice?.delta?.content;
        if (part && typeof part === 'string' && !onText(part,performance.now())) return;
      }
      if (!finished && !controller.signal.aborted) abort('incomplete_stream');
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
      if (controller.signal.aborted) return {target,peer,status:controller.signal.reason,streams};
      if (!companion || !peerFirst || !peerDone) return {target,peer,status:'insufficient_overlap_or_recovery',streams};
      return {target,peer,streams,...essayWindows(points,text,tokenizer,peerStart,peerFirst,peerLast,peerDone)};
    } catch {
      return {target,peer,status:controller.signal.reason ?? 'stream_interrupted',streams};
    } finally {
      clearTimeout(timer); clearInterval(guard);
      abort('finished');
      await companion;
    }
  };
  const [a,b] = pair.keys;
  const forward = await direction(a,b);
  const reverse = await direction(b,a);
  return {profile:'cat-essay', observed_at:new Date().toISOString(), forward, reverse};
}
