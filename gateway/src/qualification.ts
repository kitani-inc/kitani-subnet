/** Inputs come from the gateway's funded evidence, never from the miner.
 * Operator totals include sibling hotkeys, even if currently disconnected.
 * Operator time is the union of eligible intervals, not the sum across GPUs.
 */
export type TrialCandidate = {
  hotkey: string;
  operator: string;
  onlineSeconds: number;
  completed: number;
  operatorCompleted: number;
  operatorOnlineSeconds: number;
};

type Lane = {
  opportunities: number;
  lastOpportunity: number;
  pending: number;
  operators: Map<string, number>;
  hotkeys: Map<string, number>;
  lastOperator: string;
  lastHotkey: Map<string, string>;
};

const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validTime = (n: number) => Number.isFinite(n) && n >= 0;

// On equal rates, continue after the last ID and wrap. The candidate array
// can change order when a miner reconnects, so never rotate by array index.
function earlier(a: string, b: string, last: string) {
  return (a > last) === (b > last) ? a < b : a > last;
}

/** Called only for ordinary fresh paid opportunities, after all route filters.
 * Demand and delivered are settled counts for the same trailing model/tier hour.
 * Only pacing and provisional assignments live here. A missed/failed assignment
 * creates no permanent credit and becomes eligible for catch-up after refresh.
 */
export class QualificationScheduler {
  private lanes = new Map<string, Lane>();

  resetPending() {
    for (const lane of this.lanes.values()) {
      lane.pending = 0;
      lane.operators.clear();
      lane.hotkeys.clear();
    }
  }

  pick(model: string, zdr: boolean, vacant: boolean, candidates: readonly TrialCandidate[],
       demand: number, delivered: number, now: number): string | undefined {
    if (!candidates.length || !validCount(demand) || !validCount(delivered) || !Number.isFinite(now)) return;
    const key = (zdr ? 'zdr:' : 'open:') + model;
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { opportunities: 0, lastOpportunity: now, pending: 0, operators: new Map(), hotkeys: new Map(),
        lastOperator: '', lastHotkey: new Map() };
      this.lanes.set(key, lane);
    }

    // During bursts admit at most one trial per five fresh opportunities.
    // If fresh starts are rare, allow the next one after a minute of silence.
    const idle = now - lane.lastOpportunity >= 60_000;
    lane.lastOpportunity = now;
    lane.opportunities = Math.min(5, lane.opportunities + 1);
    if (!idle && lane.opportunities < 5) return;
    // A positive but sparse hour would otherwise always round down to zero.
    const target = demand ? Math.max(1, Math.floor(demand / (vacant ? 10 : 20))) : 0;
    if (delivered + lane.pending >= target) return;

    // Rank operators first. Adding another hotkey can change which sibling
    // is chosen, never the operator's rank. Including the prospective pick
    // prevents a new key with no history jumping ahead of a long waiter.
    let best: TrialCandidate | undefined;
    let bestOperatorRate = Infinity, bestKeyRate = Infinity;
    for (const c of candidates) {
      if (!c.operator || !c.hotkey || !validTime(c.onlineSeconds) || !validTime(c.operatorOnlineSeconds) ||
          !validCount(c.completed) || !validCount(c.operatorCompleted)) continue;
      const ownerRate = (c.operatorCompleted + (lane.operators.get(c.operator) ?? 0) + 1) / Math.max(1, c.operatorOnlineSeconds);
      const keyRate = (c.completed + (lane.hotkeys.get(c.hotkey) ?? 0) + 1) / Math.max(1, c.onlineSeconds);
      if (best) {
        if (c.operator !== best.operator) {
          if (ownerRate > bestOperatorRate || (ownerRate === bestOperatorRate &&
              !earlier(c.operator, best.operator, lane.lastOperator))) continue;
        } else if (keyRate > bestKeyRate || (keyRate === bestKeyRate &&
            !earlier(c.hotkey, best.hotkey, lane.lastHotkey.get(c.operator) ?? ''))) continue;
      }
      best = c;
      bestOperatorRate = ownerRate;
      bestKeyRate = keyRate;
    }
    if (!best) return;
    lane.opportunities = 0;
    lane.pending++;
    lane.operators.set(best.operator, (lane.operators.get(best.operator) ?? 0) + 1);
    lane.hotkeys.set(best.hotkey, (lane.hotkeys.get(best.hotkey) ?? 0) + 1);
    lane.lastOperator = best.operator;
    lane.lastHotkey.set(best.operator, best.hotkey);
    return best.hotkey;
  }
}
