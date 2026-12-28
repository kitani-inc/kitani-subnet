import { GLM_FLASH, bindGlmPeers, canRecheckGlm, confirmsGlm } from './glm-first';
import { checkDriftControls, matchingGreedy, qwen38, tailOnly } from './qwen38-drift';
import { borderlineFirst, corroboratesFirst } from './sampled-first';
import { createHash } from 'node:crypto';
import type { VerifierReliability } from './verifier-reliability';
import {hasImages} from './vision';
import type { SpotResult, SpotTrace } from './spot-audit';
import type { Hub } from './hub';
import type { Tier } from './identity';
import { agreement, MIN_SPOT_POSITIONS, DEFAULT_THRESHOLDS, greedy, minerRequest, positionsFromChunks, probeBody, scoreAny, seededThresholds, type Fingerprint, type Position } from './verify';

/**
 * Spot checks: a random share of real requests is re-run by another miner (a "verifier") and the
 * token distributions compared. Verifiers are long-running miners with qualifying histories, chosen by the
 * gateway at random; they never pick their work, never check themselves or a miner on their IP, and
 * never learn whose reply they are checking. Verifiers start idle and competing work cancels
 * their replay. A mismatch is retried on the same verifier when idle:
 *
 *   miner ≈ verifier 1                       → miner ok, verifier 1 credited
 *   miner ≠ v1, miner ≈ verifier 2           → miner ok; v1 gates only if an independent reference corroborates
 *   miner ≠ v1, miner ≠ v2, reference given  → compare against the Kitani-run reference
 *   miner ≠ v1, miner ≠ v2, v1 ≈ v2, no ref  → two independent verifiers agree: miner caught
 *   otherwise, no reference                  → recorded as unconfirmed, no penalty
 *   no eligible verifier, reference given    → the reference checks the miner directly
 *
 * Verifiers get the request the miner got (same fields, same limits) re-run greedily (temperature 0), and the
 * gateway stops reading after a few tokens, so a re-run looks like any other greedy customer request.
 *
 * Comparisons use the model's calibrated cross-GPU limits (honest miners on other cards drift further than
 * the defaults allow). A match over fewer than MIN_COMPARED positions (the miner sampled away from the greedy
 * path at once) is inconclusive: nobody is credited or penalised on it. A sampled token outside the trusted top-5
 * with a matching distribution is also inconclusive. Greedy outliers still fail.
 *
 * Verifiers are themselves checked with known-answer tasks: fingerprint probes sent exactly like
 * spot checks, so a verifier cannot tell which of its checks are being graded.
 */
export interface SpotStore {
  /** Long-running (≥ minimum age) with no unresolved integrity failures. */
  eligible(hotkey: string): Promise<boolean>;
  record(hotkey: string, kind: 'spot' | 'verifier', ok: boolean, model: string, detail?: string): Promise<void>;
  credit(hotkey: string, model: string): Promise<void>;
}
export const QWEN38 = qwen38;
export interface SpotOptions {
  reliability?: VerifierReliability;
  deferDrift?: (miner:string, voters:string[], controls?:()=>Promise<boolean>)=>Promise<boolean>;
  reviewReference?: (body: Record<string, unknown>) => Promise<unknown[]>;
  hub: Hub; store: SpotStore; fingerprints: Map<string, Fingerprint>;
  rate: number;              // share of requests spot-checked
  knownAnswerRate: number;   // share of verifier assignments that are known-answer tests
  reference?: (body: Record<string, unknown>) => Promise<unknown[]>;
  random?: () => number;
  log?: (event: Record<string, unknown>) => void;
  audit?: (trace: SpotTrace, outcome: SpotResult) => void;
  onOutcome?: (outcome: Outcome, model: string, tier: Tier) => void;
  /** A confirmed cheat: the gateway stops routing that model to the miner. */
  onCaught?: (miner: string, model: string) => void;
}
export type Outcome = 'skipped' | 'no_verifier' | 'agreed' | 'verifier_lied' | 'miner_caught' | 'unconfirmed' | 'inconclusive' | 'known_answer_passed' | 'known_answer_failed' | 'reference_agreed';

const SPOT_TOKENS = 16;
/** Fewer compared positions than this decide nothing (one or two tokens agree by chance with a smaller model). */
export const MIN_COMPARED = MIN_SPOT_POSITIONS;
type Verdict = 'pass' | 'fail' | 'short';

export class SpotChecker {
  private random: () => number;
  constructor(private o: SpotOptions) { this.random = o.random ?? Math.random; }

  /** Called after a request settles. Never throws and never delays the customer. */
  maybe(model: string, request: Record<string, unknown>, miner: string, tier: Tier, observed: Position[]) {
    if (this.random() >= this.o.rate || observed.length < MIN_COMPARED) return;
    void this.check(model, request, miner, tier, observed)
      .then(outcome => this.o.onOutcome?.(outcome, model, tier))
      .catch(() => this.o.log?.({ spot: 'error' }));
  }


  private async candidates(model: string, miner: string, tier: Tier, exclude?: Set<string>, excludedIps?: Set<string | null>, vision=false) {
    // Draw owners first so extra keys cannot multiply verifier assignments
    // or supply both votes against another miner.
    const groups = new Map<string, string[]>();
    for (const peer of this.o.hub.peers(model, miner, tier, true)) {
      if(vision&&!this.o.hub.visionReady(peer,model))continue;
      const owner = this.o.hub.ownerOf(peer);
      if (exclude?.has(owner) || excludedIps?.has(this.o.hub.auditPeer(peer))) continue;
      const keys = groups.get(owner);
      if (keys) keys.push(peer);
      else groups.set(owner, [peer]);
    }
    const shuffle = <T>(items: T[]) => {
      for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(this.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
      }
      return items;
    };
    const out: string[] = [];
    const policy=this.o.reliability;
    const counts=policy?.rotationCounts(model,k=>this.o.hub.ownerOf(k));
    const ordered=shuffle([...groups.entries()]);
    // Keep the random draw below the cap and for ties. If the pool is
    // thin, exhaust the least-used eligible owners first, including for seat #2.
    if (counts?.size) {
      const priority = (owner:string) => {
        const n = counts.get(owner) ?? 0;
        return n < 40 ? 0 : n;
      };
      ordered.sort(([a],[b])=>priority(a)-priority(b));
    }
    const usedIps=new Set<string>();
    while (ordered.length) {
      const [owner,keys]=ordered.shift()!;
      for (const peer of shuffle(keys)) {
        // Replace a flagged voter before seeing its output. Neither a pass nor
        // a penalty can depend on it. The normal two clean votes are still required.
        const status=policy?.status(model,peer);
        if (status?.suspended || status?.review) continue;
        const ip=policy && this.o.hub.auditPeer(peer);
        if (policy && (!ip || usedIps.has(ip))) continue;
        if (await this.o.store.eligible(peer)) {
          if (ip) usedIps.add(ip);
          out.push(peer);
          if (!exclude && model===QWEN38 && policy && counts && out.length===1) {
            // Prefer an under-used pair within the same rotation class.
            // Never remove the fallback or relax owner/IP/eligibility checks.
            const pairs=policy.pairCounts(model,owner,k=>this.o.hub.ownerOf(k));
            const order=(o:string)=>[(counts.get(o)??0)>=40?1:0,Math.max(0,(pairs.get(o)??0)-19)];
            ordered.sort(([a],[b])=>order(a)[0]-order(b)[0] || order(a)[1]-order(b)[1]);
          }
          break;
        }
      }
      if (out.length === (exclude ? 1 : 2)) break;
    }
    return out;
  }

  // Extra controls run separately, never instead of the customer spot check.
  // Only a local fingerprint is dispatched. No penalty, credit or customer input.
  private async extraControl(model:string,miner:string,tier:Tier) {
    const policy=this.o.reliability, fp=this.o.fingerprints.get(model);
    if (!policy || !fp || this.random()>=0.25) return;
    const counts=model===QWEN38?policy.rotationCounts(model,k=>this.o.hub.ownerOf(k)):undefined;
    const eligible=this.o.hub.peers(model,miner,tier,true).filter(k=>{
      const status=policy.status(model,k);
      return status.audit || (!status.suspended && (counts?.get(this.o.hub.ownerOf(k))??0)>=40);
    });
    const key=eligible[Math.floor(this.random()*eligible.length)];
    if (!key || !await this.o.store.eligible(key)) return;
    await policy.exclusive(model,key,async()=>{
      const probes=fp.probes.filter(p=>p.positions.length>=8);
      const probe=probes[Math.floor(this.random()*probes.length)];
      if (!probe) return;
      const got=await this.run(key,miner,tier,probeBody(fp,probe),fp.max_tokens);
      if (!got || got.length<probe.positions.length) return;
      const score=scoreAny(fp,new Map([[probe.id,got]]),[probe.id]);
      if (score.reason==='too_few_positions') return;
      const probeTag=createHash('sha256').update(JSON.stringify(probe.messages)).digest('hex').slice(0,16);
      this.o.audit?.({model,miner,sampled:false,thresholds:this.thresholds(model),
        checks:[{source:'control',verifier:key,probeTag,score}]},'control');
    });
  }

  private async run(hotkey: string, origin: string, tier: Tier, body: Record<string, unknown>, positions: number) {
    try {
      const result = positionsFromChunks(await this.o.hub.collectIdlePeer(hotkey, origin, tier, body, positions));
      return result.length ? result : null;
    } catch { return null; }
  }

  /** The model's calibrated cross-GPU limits (as for seeded references), not the same-GPU defaults. */
  private thresholds(model: string) { return seededThresholds(this.o.fingerprints.get(model)?.thresholds ?? DEFAULT_THRESHOLDS); }

  private compare(model: string, trusted: Position[] | null, other: Position[], sampled = false) {
    if (!trusted) return null;
    const t = this.thresholds(model), a = agreement(trusted, other, t);
    let verdict: Verdict;
    // A customer can sample the tail even when the top five match exactly. This
    // alone proves neither correctness nor fraud. Peer-to-peer replays are greedy.
    if (a.outside > 0) verdict = sampled && a.overlap >= t.overlap && a.distance <= t.distance ? 'short' : 'fail';
    else if (a.compared >= MIN_COMPARED) verdict = a.pass ? 'pass' : 'fail';
    else verdict = a.overlap < t.overlap / 2 || a.distance > t.distance * 2 ? 'fail' : 'short';
    // A sampled fifth choice may change membership at the
    // cutoff even though the four leading choices agree on the shared prefix.
    const sampledTailBoundary = sampled && verdict === 'fail' && a.outside === 1 &&
      a.distance <= t.distance && trusted.slice(0,a.compared).every((p,i)=>{
        const q = other[i];
        if (p.top.length !== 5 || q.top.length !== 5) return false;
        const ranked = (v: Position) => [...v.top].sort((x,y)=>y.logprob-x.logprob);
        const left = ranked(p), right = ranked(q);
        if (new Set(left.map(x=>x.token)).size !== 5 || new Set(right.map(x=>x.token)).size !== 5) return false;
        // Bound each rank separately, including the two alternatives at the cutoff.
        // Only the final sampled position can differ in membership.
        if (!left.every((x,j)=>Math.abs(x.logprob-right[j].logprob) <= t.distance &&
          (j===4 || x.token===right[j].token))) return false;
        return i===a.compared-1
          ? left[4].token!==right[4].token && q.token===right[4].token && p.token===left[0].token
          : left[4].token===right[4].token && q.token===left[0].token;
      });
    return { verdict, sampledTailBoundary, compared: a.compared, overlap: a.overlap, distance: Number.isFinite(a.distance) ? a.distance : null,
      outside: a.outside, reason: a.reason };
  }

  // This reviewer can flag a disputed result for human inspection only. It never
  // votes, earns credit, clears a mismatch or supplies evidence for an extra gate.
  private async review(trace: SpotTrace, tier: Tier, body: Record<string,unknown>, tokens: number,
    peers: string[], ready: () => void, score: (result: Position[], verifier?: string) => void) {
    const {model,miner} = trace;
    if (tier==='open' && model===QWEN38 && this.o.reviewReference) {
      ready();
      try {
        const result = positionsFromChunks(await this.o.reviewReference(minerRequest(body,tokens)));
        if (result.length) { score(result); return; }
      } catch { /* fall back to a separately identified peer */ }
      trace.checks.push({source:'independent_reference', score:null});
    }
    const hub = this.o.hub;
    const keys = [miner,...peers];
    const owners = keys.map(k=>hub.sessionOwner(k));
    const ips = keys.map(k=>hub.auditPeer(k));
    if (owners.some(x=>!x) || ips.some(x=>!x)) return;
    const others = await this.candidates(model,miner,tier,new Set(keys.map(k=>hub.ownerOf(k))),new Set([...ips,null]));
    for (const key of others) {
      const owner = hub.sessionOwner(key), ip = hub.auditPeer(key);
      if (!owner || !ip || ips.includes(ip) || owners.includes(owner) || keys.includes(key)) continue;
      if (keys.some((k,i)=>hub.sessionOwner(k)!==owners[i] || hub.auditPeer(k)!==ips[i])) return;
      const pending = this.run(key,miner,tier,body,tokens);
      ready();
      const result = await pending;
      if (result && hub.sessionOwner(key)===owner && hub.auditPeer(key)===ip) score(result,key);
      else trace.checks.push({source:'third_peer', verifier:key, score:null});
      return;
    }
  }

  /** The reference only needs the compared positions: ask it for just those. */
  private async referee(body: Record<string, unknown>, tokens: number) {
    if (!this.o.reference) return null;
    try {
      const positions = positionsFromChunks(await this.o.reference(minerRequest(greedy(body), tokens)));
      return positions.length ? positions : null;
    }
    catch { this.o.log?.({ spot: 'reference_error' }); return null; }
  }

  async check(model: string, request: Record<string, unknown>, miner: string, tier: Tier, observed: Position[]): Promise<Outcome> {
    const trace: SpotTrace = {model, miner, thresholds:this.thresholds(model), checks:[],
      sampled:request.temperature !== 0 && request.top_k !== 1};
    let outcome: SpotResult = 'error';
    try {
      outcome = await this.decide(trace, request, tier, observed);
      if (this.o.reliability) void this.extraControl(model,miner,tier)
        .catch(()=>this.o.log?.({spot:'control_unavailable',model}));
      return outcome;
    } finally {
      try { this.o.audit?.(trace, outcome); }
      catch { this.o.log?.({spot:'audit_unavailable'}); }
    }
  }

  private async decide(trace:SpotTrace, request:Record<string,unknown>, tier:Tier, observed:Position[]):Promise<Outcome> {
    const {model,miner,sampled}=trace;
    const verifiers = await this.candidates(model, miner, tier,undefined,undefined,hasImages(request));
    const tokens = Math.min(SPOT_TOKENS, observed.length);
    const fp = this.o.fingerprints.get(model);
    // Known-answer task: grade a verifier against the fingerprint instead of checking the miner.
    if (verifiers.length && fp && this.random() < this.o.knownAnswerRate) {
      const v = verifiers[0], probe = fp.probes[Math.floor(this.random() * fp.probes.length)];
      const grade = async (p: typeof probe) => {
        const got = await this.run(v, miner, tier, probeBody(fp, p), fp.max_tokens);
        if (!got || got.length < p.positions.length) return null;
        const score = scoreAny(fp, new Map([[p.id, got]]), [p.id]);
        const ref = [fp,...(fp.variants ?? [])].find(r => (r.hardware ?? 'primary') === score.reference);
        trace.checks.push({source:'known',verifier:v,score});
        return {...score, thresholds: ref?.thresholds};
      };
      const first = await grade(probe);
      if (!first) return 'unconfirmed';
      if (first.pass) {
        await this.o.store.record(v, 'verifier', true, model, 'known_answer');
        await this.o.store.credit(v, model);
        return 'known_answer_passed';
      }
      if (first.reason !== 'spread_mismatch') return 'unconfirmed';
      // A failed verifier row immediately gates the epoch. Never persist a
      // provisional failure there, even if the epoch closes during the retry.
      const other = fp.probes.filter(p => p.id !== probe.id &&
        JSON.stringify(p.messages) !== JSON.stringify(probe.messages));
      const retry = other[Math.floor(this.random() * other.length)];
      const second = retry ? await grade(retry) : null;
      const confirmed = second?.reason === 'spread_mismatch' && !second.pass;
      this.o.log?.({spot:'known_answer_review', verifier:v, model, first, second, confirmed});
      if (!confirmed) return 'unconfirmed';
      await this.o.store.record(v, 'verifier', false, model, 'known_answer_confirmed');
      return 'known_answer_failed';
    }
    const [v1, v2] = verifiers, rerun = greedy(request);
    // Customer logprobs may be wider than the five requested on replays.
    // Compare equal widths without mutating the response sent to the customer.
    const topFive = (ps: Position[]) => ps.map(p => p.top.length <= 5 ? p :
      { ...p, top: [...p.top].sort((a,b) => b.logprob - a.logprob).slice(0,5) });
    const candidate = topFive(observed);
    const evaluate = (sample: Position[] | null) => this.compare(model, sample, candidate, sampled);
    const glmPeers = model===GLM_FLASH && fp && tier==='open' && !this.o.reference && v1 && v2
      ? bindGlmPeers(this.o.hub,miner,v1,v2) : undefined;
    const glmRuns: Position[][] = [];
    const tails=new Set<string>();
    const bind=model===QWEN38 && tier==='open' && request.temperature===0 && !sampled &&
      !this.o.reference && !this.o.reviewReference && fp && v1 && v2 && this.o.deferDrift &&
      this.o.hub.bindSpotSessions?.([miner,v1,v2]);
    const qwenRuns:Position[][]=[];
    const replay = async (verifier: string | undefined) => {
      if (!verifier) return null;
      const run = async () => {
        const result = await this.run(verifier, miner, tier, rerun, tokens);
        return result && topFive(result);
      };
      const sample = await run(), first = evaluate(sample);
      trace.checks.push({source:'peer',verifier,score:first});
      if (first?.verdict !== 'fail') return sample;
      const retry = await run(), second = evaluate(retry);
      trace.checks.push({source:'retry',verifier,score:second});
      if (glmPeers && sample && retry) glmRuns.push(sample,retry);
      if (bind && sample && retry) qwenRuns.push(sample,retry);
      if (model===QWEN38 && tier==='open' && sample && retry && second?.verdict==='fail' &&
          tailOnly(sample,candidate,trace.thresholds) && tailOnly(retry,candidate,trace.thresholds))
        tails.add(verifier);
      this.o.log?.({spot: 'idle_verifier_retry', model, miner, verifier, first, second, verdict: second?.verdict ?? 'unavailable'});
      return retry;
    };
    const reference = async () => {
      const ref = await this.referee(request, tokens);
      const result = ref && topFive(ref);
      trace.checks.push({source:'reference',score:evaluate(result)});
      return result;
    };
    const restricted = (key:string) => {
      const status=this.o.reliability?.status(model,key);
      return status?.suspended || status?.review;
    };
    const r1 = await replay(v1), j1 = evaluate(r1)?.verdict;
    if (j1 === 'pass' && !restricted(v1)) {
      await this.o.store.record(miner, 'spot', true, model);
      await this.o.store.credit(v1, model);
      return 'agreed';
    }
    // v1 disagreed (or failed, or there is none): escalate. A verifier that does not answer is not credited, not punished.
    const r2 = await replay(v2), j2 = evaluate(r2)?.verdict;
    if (j2 === 'pass' && !restricted(v2)) {
      await this.o.store.record(miner, 'spot', true, model);
      await this.o.store.credit(v2, model);
      if (j1 !== 'fail' || !r1) return 'agreed';
      const ref = await reference();
      if (evaluate(ref)?.verdict !== 'pass' || this.compare(model, ref, r1)?.verdict !== 'fail') return 'inconclusive';
      await this.o.store.record(v1, 'verifier', false, model, 'contradicted_by_reference');
      return 'verifier_lied';
    }
    const ref = await reference(), jr = evaluate(ref)?.verdict;
    const mutual = r2 && this.compare(model, r1, r2);
    if (mutual) trace.checks.push({source:'mutual',score:mutual});
    if (j1 === 'fail' || j2 === 'fail' || jr === 'fail') {
      this.o.log?.({spot: 'comparison', model, miner, sampled, thresholds: this.thresholds(model),
        first: evaluate(r1), second: evaluate(r2), mutual, reference: evaluate(ref) });
    }
    // Keep the normal independent replays and retries. Suppress a gate only
    // when every failed comparison against the customer output is ambiguous.
    // Never count the ambiguous result as successful work or verifier credit.
    const failures = trace.checks.filter(x=>x.source!=='mutual' && x.score?.verdict==='fail');
    if (model==='qwen/qwen3.8-27b-uncensored' && sampled &&
        (request.top_k === undefined || request.top_k === -1 || request.top_k === 0 ||
          (typeof request.top_k === 'number' && request.top_k >= 5)) &&
        failures.length && failures.every(x=>x.score?.sampledTailBoundary) &&
        (jr==='fail' || (!ref && j1==='fail' && j2==='fail' && mutual?.verdict==='pass'))) {
      return 'inconclusive';
    }
    if (!ref) {
      // No reference: two independent verifiers that agree with each other and not with the miner settle it.
      if ((v1 && restricted(v1)) || (v2 && restricted(v2))) return 'inconclusive';
      if (!model.startsWith('qwen/qwen4-35b-a3b') && j1 === 'fail' && j2 === 'fail' && mutual?.verdict === 'pass') {
        // Require affirmative evidence from all four comparisons. A missing
        // replay, cooldown or database error leaves enforcement unchanged.
        if (model===QWEN38 && tier==='open' && v1 && v2 && v1!==v2 && tails.size===2 &&
            mutual.compared===16 && !mutual.outside && this.o.deferDrift) {
          try {
            if (await this.o.deferDrift(miner,[v1,v2])) {
              trace.driftDeferred=true;
              return 'inconclusive';
            }
          } catch { this.o.log?.({spot:'drift_review_unavailable',model}); }
        }
        // Independent controls for a verified, complete greedy prefix. A
        // callback, stale session or new restriction cannot manufacture a pass.
        if (bind && fp && v1 && v2 && this.o.deferDrift && matchingGreedy(trace,candidate,qwenRuns)) {
          try {
            let proved=false;
            const stable=()=>bind() && !restricted(v1) && !restricted(v2);
            const controls=async()=>{
              trace.greedyControls=false;
              proved=stable() && await checkDriftControls(fp,(body,n)=>this.o.hub.collect(miner,body,n)) && stable();
              trace.greedyControls=proved;
              return proved;
            };
            if (stable() && await this.o.deferDrift(miner,[v1,v2],controls) && proved && stable()) {
              trace.driftDeferred=true;
              return 'inconclusive';
            }
          } catch { this.o.log?.({spot:'drift_control_unavailable',model}); }
        }
        // Recheck only a narrow sampled disagreement. Never tell a peer the
        // selected token. Extra evidence can make a check inconclusive, not pass.
        if (r1 && r2 && v1 && v2 && borderlineFirst(trace,miner) &&
            typeof request.temperature==='number' && Number.isFinite(request.temperature) &&
            request.temperature>0 && request.top_p!==0) {
          const wider={...rerun,top_logprobs:10};
          const [a,b]=await Promise.all([v1,v2].map(v=>this.run(v,miner,tier,wider,tokens)));
          trace.tailConfirmed=!!(a?.[0] && b?.[0] &&
            corroboratesFirst(candidate[0],r1[0],a[0],request.top_k) &&
            corroboratesFirst(candidate[0],r2[0],b[0],request.top_k));
          if (trace.tailConfirmed) return 'inconclusive';
        } else if (glmPeers?.() && canRecheckGlm(trace,request,candidate,glmRuns)) {
          const wider={...rerun,top_logprobs:10};
          const [a,b]=await Promise.all([v1,v2].map(v=>this.run(v,miner,tier,wider,tokens)));
          trace.glmWideConfirmed=!!(a && b && !restricted(v1) && !restricted(v2) && glmPeers() &&
            confirmsGlm(trace,request,candidate[0],glmRuns,a,b));
          if (trace.glmWideConfirmed) return 'inconclusive';
        }
        // The hub requires the origin to be connected when a third replay starts.
        // Bound only the dispatch wait. Never wait for its answer to gate the miner.
        let ready!: () => void;
        const started = new Promise<void>(resolve => { ready = resolve; });
        const monitor = [v1,v2].some(key=>key && this.o.reliability?.status(model,key).audit);
        const review = ((model===QWEN38 && tier==='open') || monitor) && r1 && r2 && v1 && v2
          ? this.review(trace,tier,rerun,tokens,[v1,v2],ready,(positions,verifier)=>{
              const result = topFive(positions);
              const score = evaluate(result);
              trace.checks.push({source:verifier?'third_peer':'independent_reference',verifier,score});
              for (const [key,sample] of [[v1,r1],[v2,r2]] as const)
                trace.checks.push({source:'review_vs_peer',verifier:key,score:this.compare(model,result,sample)});
              if (score?.verdict==='pass') this.o.log?.({spot:model===QWEN38?'qwen38_review_conflict':'peer_review_conflict',model,miner,source:verifier?'peer':'reference'});
            }).catch(()=>{ this.o.log?.({spot:'review_unavailable',model}); }).finally(ready) : undefined;
        await this.o.store.record(miner, 'spot', false, model, 'verifiers_confirmed_mismatch');
        await this.o.store.credit(v1, model); await this.o.store.credit(v2, model);
        if (review) await Promise.race([started, new Promise<void>(resolve => setTimeout(resolve, 500))]);
        this.o.onCaught?.(miner, model);
        await review;
        return 'miner_caught';
      }
      if (!r1 && !r2) return 'no_verifier';
      if (j1 !== 'fail' && j2 !== 'fail') return 'inconclusive';
      this.o.log?.({ spot: 'unconfirmed', model, miner, v1, v2 });
      return 'unconfirmed';
    }
    if (jr === 'short') return 'inconclusive';
    if (jr === 'pass') {
      await this.o.store.record(miner, 'spot', true, model, 'reference_cleared');
      let contradicted = false;
      for (const [v, j, sample] of [[v1, j1, r1], [v2, j2, r2]] as const) {
        if (!v || j !== 'fail' || !sample || this.compare(model, ref, sample)?.verdict !== 'fail') continue;
        await this.o.store.record(v, 'verifier', false, model, 'contradicted_by_reference');
        contradicted = true;
      }
      return contradicted ? 'verifier_lied' : 'reference_agreed';
    }
    await this.o.store.record(miner, 'spot', false, model, 'reference_confirmed_mismatch');
    for (const [v, r] of [[v1, r1], [v2, r2]] as const) if (v && r && this.compare(model, ref, r)?.verdict === 'pass') await this.o.store.credit(v, model);
    this.o.onCaught?.(miner, model);
    return 'miner_caught';
  }
}
