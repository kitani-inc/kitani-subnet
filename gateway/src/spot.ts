import type { Hub } from './hub';
import type { Tier } from './identity';
import { agreement, minerRequest, positionsFromChunks, probeBody, scoreAny, type Fingerprint, type Position } from './verify';

/**
 * Spot checks: a random share of real requests is re-run by another miner (a "verifier") and the
 * token distributions compared. Verifiers are long-running miners with a clean record, chosen by the
 * gateway at random; they never pick their work, never check themselves or a miner on their IP, and
 * never learn whose reply they are checking. One verifier's verdict never penalises anyone:
 *
 *   miner ≈ verifier 1                       → miner ok, verifier 1 credited
 *   miner ≠ v1, miner ≈ verifier 2           → v1 marked dishonest, miner ok
 *   miner ≠ v1, miner ≠ v2, reference given  → the reference (a Kitani-run GPU) decides who lied
 *   miner ≠ v1, miner ≠ v2, v1 ≈ v2, no ref  → two independent verifiers agree: miner caught
 *   otherwise, no reference                  → recorded as unconfirmed, no penalty
 *   no eligible verifier, reference given    → the reference checks the miner directly
 *
 * Verifiers get exactly the request the miner got (same fields, same limits), and the gateway stops
 * reading after a few tokens, so a re-run is indistinguishable from customer traffic.
 *
 * Verifiers are themselves checked with known-answer tasks: fingerprint probes sent exactly like
 * spot checks, so a verifier cannot tell which of its checks are being graded.
 */
export interface SpotStore {
  /** Long-running (≥ minimum age) with no failed spot/verifier/verify check in the lookback window. */
  eligible(hotkey: string): Promise<boolean>;
  record(hotkey: string, kind: 'spot' | 'verifier', ok: boolean, model: string, detail?: string): Promise<void>;
  credit(hotkey: string, model: string): Promise<void>;
}
export interface SpotOptions {
  hub: Hub; store: SpotStore; fingerprints: Map<string, Fingerprint>;
  rate: number;              // share of requests spot-checked
  knownAnswerRate: number;   // share of verifier assignments that are known-answer tests
  reference?: (body: Record<string, unknown>) => Promise<unknown[]>;
  random?: () => number;
  log?: (event: Record<string, unknown>) => void;
  onOutcome?: (outcome: Outcome, model: string, tier: Tier) => void;
  /** A confirmed cheat: the gateway stops routing that model to the miner. */
  onCaught?: (miner: string, model: string) => void;
}
export type Outcome = 'skipped' | 'no_verifier' | 'agreed' | 'verifier_lied' | 'miner_caught' | 'unconfirmed' | 'known_answer_passed' | 'known_answer_failed' | 'reference_agreed';

const SPOT_TOKENS = 16;

export class SpotChecker {
  private random: () => number;
  constructor(private o: SpotOptions) { this.random = o.random ?? Math.random; }

  /** Called after a request settles. Never throws and never delays the customer. */
  maybe(model: string, request: Record<string, unknown>, miner: string, tier: Tier, observed: Position[]) {
    if (this.random() >= this.o.rate || !observed.length) return;
    void this.check(model, request, miner, tier, observed)
      .then(outcome => this.o.onOutcome?.(outcome, model, tier))
      .catch(e => this.o.log?.({ spot: 'error', error: String(e) }));
  }


  private async candidates(model: string, miner: string, tier: Tier) {
    // Draw owners first so extra keys cannot multiply verifier assignments
    // or supply both votes against another miner.
    const groups = new Map<string, string[]>();
    for (const peer of this.o.hub.peers(model, miner, tier)) {
      const owner = this.o.hub.ownerOf(peer);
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
    for (const keys of shuffle([...groups.values()])) {
      for (const peer of shuffle(keys)) {
        if (await this.o.store.eligible(peer)) {
          out.push(peer);
          break;
        }
      }
      if (out.length === 2) break;
    }
    return out;
  }

  private async run(hotkey: string, body: Record<string, unknown>, positions: number) {
    try { const p = positionsFromChunks(await this.o.hub.collect(hotkey, body, positions)); return p.length ? p : null; } catch { return null; }
  }

  /** The reference only needs the compared positions: ask it for just those. */
  private async referee(body: Record<string, unknown>, tokens: number) {
    if (!this.o.reference) return null;
    try {
      const positions = positionsFromChunks(await this.o.reference(minerRequest(body, tokens)));
      return positions.length ? positions : null;
    }
    catch (e) { this.o.log?.({ spot: 'reference_error', error: String(e) }); return null; }
  }

  async check(model: string, request: Record<string, unknown>, miner: string, tier: Tier, observed: Position[]): Promise<Outcome> {
    const verifiers = await this.candidates(model, miner, tier);
    const tokens = Math.min(SPOT_TOKENS, observed.length);
    const fp = this.o.fingerprints.get(model);
    // Known-answer task: grade a verifier against the fingerprint instead of checking the miner.
    if (verifiers.length && fp && this.random() < this.o.knownAnswerRate) {
      const v = verifiers[0], probe = fp.probes[Math.floor(this.random() * fp.probes.length)];
      const got = await this.run(v, probeBody(fp, probe), fp.max_tokens);
      if (!got || got.length < probe.positions.length) return 'unconfirmed';
      const score = scoreAny(fp, new Map([[probe.id, got]]), [probe.id]);
      if (!score.pass && score.reason !== 'spread_mismatch') return 'unconfirmed';
      const ok = score.pass;
      await this.o.store.record(v, 'verifier', ok, model, ok ? 'known_answer' : 'known_answer_failed');
      if (ok) await this.o.store.credit(v, model);
      return ok ? 'known_answer_passed' : 'known_answer_failed';
    }
    const [v1, v2] = verifiers;
    const r1 = v1 ? await this.run(v1, request, tokens) : null;
    if (r1 && agreement(r1, observed).pass) {
      await this.o.store.record(miner, 'spot', true, model);
      await this.o.store.credit(v1, model);
      return 'agreed';
    }
    // v1 disagreed (or failed, or there is none): escalate. A verifier that does not answer is not credited, not punished.
    const r2 = v2 ? await this.run(v2, request, tokens) : null;
    if (r2 && agreement(r2, observed).pass) {
      await this.o.store.record(miner, 'spot', true, model);
      if (r1) await this.o.store.record(v1, 'verifier', false, model, 'disagreed_with_majority');
      await this.o.store.credit(v2, model);
      return 'verifier_lied';
    }
    const ref = await this.referee(request, tokens);
    if (!ref) {
      // No reference: two independent verifiers that agree with each other and not with the miner settle it.
      if (r1 && r2 && agreement(r1, r2).pass) {
        await this.o.store.record(miner, 'spot', false, model, 'verifiers_confirmed_mismatch');
        await this.o.store.credit(v1, model); await this.o.store.credit(v2, model);
        this.o.onCaught?.(miner, model);
        return 'miner_caught';
      }
      if (!r1 && !r2) return 'no_verifier';
      this.o.log?.({ spot: 'unconfirmed', model, miner, v1, v2 });
      return 'unconfirmed';
    }
    if (agreement(ref, observed).pass) {
      await this.o.store.record(miner, 'spot', true, model, 'reference_cleared');
      for (const [v, r] of [[v1, r1], [v2, r2]] as const) if (v && r) await this.o.store.record(v, 'verifier', false, model, 'contradicted_by_reference');
      return r1 || r2 ? 'verifier_lied' : 'reference_agreed';
    }
    await this.o.store.record(miner, 'spot', false, model, 'reference_confirmed_mismatch');
    for (const [v, r] of [[v1, r1], [v2, r2]] as const) if (v && r && agreement(ref, r).pass) await this.o.store.credit(v, model);
    this.o.onCaught?.(miner, model);
    return 'miner_caught';
  }
}
