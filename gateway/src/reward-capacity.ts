import { GpuWorkVerifier, GPU_WORK_MAX_PRODUCTS, GPU_WORK_MS, type GpuWorkResult } from './gpu-work';
import type { GpuCandidate } from './gpu-work-pilot';
import type { Socket } from './hub';

export interface CapacityWindow {
  started: number;
  eligible: number;
  attempted: number;
  usable: boolean;
  partialVerified?: boolean;
  cappedHotkeys?: string[];
  busyHotkeys?: string[];
  unpaidBusyHotkeys?: string[];
  rates: Record<string, number>;
}

// A common wall-clock opportunity matters: adding up independent solo tests would
// credit a single rental repeatedly. All admitted sessions enter the same roster.
export class RewardCapacity {
  readonly model = '*';
  private active?: {
    started: number;
    eligible: number;
    pending: Map<Socket, string>;
    attempted: number;
    rates: Record<string, number>;
    cappedHotkeys: string[];
    busyHotkeys: string[];
    unpaidBusyHotkeys: string[];
    unanswered: Map<Socket, string>;
    localFailure: boolean;
    sending: boolean;
  };
  private verifier = new GpuWorkVerifier<Socket>({
    now: () => this.now(),
    maxPeers: 256,
    verificationMs: 300_000,
    onResult: (socket, result) => this.complete(socket, result),
  });
  constructor(
    private save: (window: CapacityWindow) => void,
    private now = Date.now,
  ) {}
  start(candidates: GpuCandidate[]) {
    if (this.active) return;
    const started = this.now();
    const ready = candidates.filter((c) => c.supportsWork && c.idle);
    const busyHotkeys = candidates.filter(c => c.supportsWork && !c.idle && c.paidBusy).map(c => c.hotkey);
    const unpaidBusyHotkeys = candidates.filter(c => c.supportsWork && !c.idle && !c.paidBusy && c.unpaidBusy).map(c => c.hotkey);
    const valid = candidates.length <= 256 && new Set(candidates.map(c => c.hotkey)).size === candidates.length &&
      new Set(candidates.map(c => c.socket)).size === candidates.length;
    if (!valid || !ready.length) {
      this.save({ started, eligible: candidates.length, attempted: 0, usable: false, rates: {},
        ...(valid && busyHotkeys.length && {busyHotkeys}),
        ...(valid && unpaidBusyHotkeys.length && {unpaidBusyHotkeys}) });
      return;
    }
    const pending = new Map(ready.map((c) => [c.socket, c.hotkey]));
    this.active = {
      started,
      eligible: candidates.length,
      attempted: ready.length,
      pending,
      rates: {},
      cappedHotkeys: [], busyHotkeys, unpaidBusyHotkeys, unanswered: new Map(),
      localFailure: false,
      sending: true,
    };
    const round = this.active;
    for (const { socket } of ready) {
      try {
        if (!this.verifier.begin(socket, f => {
          if (socket.send(JSON.stringify(f)) === 0) throw new Error('gpu_work_send_failed');
          if (f.type === 'gpu_work_challenge') round.unanswered.set(socket, f.nonce);
          else round.unanswered.delete(socket); // Opening a commitment is already past the work phase.
        })) {
          round.localFailure = true;
          pending.delete(socket);
        }
      } catch {
        round.localFailure = true;
        this.verifier.cancel(socket);
        pending.delete(socket);
      }
    }
    // Reject excessive dispatch skew rather than combining non-overlapping windows.
    if (this.now() - started > GPU_WORK_MS / 10) round.localFailure = true;
    round.sending = false;
    this.finish();
  }
  receive(socket: Socket, frame: unknown) {
    return this.verifier.receive(socket, frame);
  }
  interrupt(socket: Socket, paidDispatch = false, unpaidDispatch = false) {
    const round = this.active;
    const key = round?.pending.get(socket);
    const elapsed = round && this.now() - round.started;
    const phase = this.verifier.preemption(socket);
    if (paidDispatch && phase === 'checking') return;
    // cancel() invokes complete() synchronously. Defer publication of the
    // last result until we know which challenge actually got cancelled.
    const sending = round?.sending;
    if (round) round.sending = true;
    try {
      const nonce = this.verifier.cancel(socket);
      if (!nonce) return;
      if (round && key && elapsed !== undefined && elapsed >= 0) {
        if (paidDispatch && (phase === 'working' || phase === 'opening')) round.busyHotkeys.push(key);
        else if (unpaidDispatch && elapsed < GPU_WORK_MS && round.unanswered.get(socket) === nonce)
          round.unpaidBusyHotkeys.push(key);
      }
      try {
        socket.send(JSON.stringify({ type: 'gpu_work_cancel', nonce }));
      } catch {
        /* The peer may have disconnected. Its sample has already been discarded. */
      }
    } finally {
      if (round) round.sending = !!sending;
      this.finish();
    }
  }
  private complete(socket: Socket, result: GpuWorkResult) {
    const round = this.active,
      key = round?.pending.get(socket);
    if (!round || !key) return;
    round.pending.delete(socket);
    if (result.localFailure) round.localFailure = true;
    if (result.status === 'verified' && result.products > 0 && result.products <= GPU_WORK_MAX_PRODUCTS &&
        result.elapsedMs >= GPU_WORK_MS) {
      round.rates[key] = (result.products * 1000) / result.elapsedMs;
      // At the protocol limit this is a proven lower bound on throughput.
      if (result.products === GPU_WORK_MAX_PRODUCTS) round.cappedHotkeys.push(key);
    }
    this.finish();
  }
  private finish() {
    const r = this.active;
    if (!r || r.sending || r.pending.size) return;
    this.active = undefined;
    const verified = Object.keys(r.rates).length;
    this.save({
      started: r.started,
      eligible: r.eligible,
      attempted: r.attempted,
      ...(r.busyHotkeys.length && {busyHotkeys:r.busyHotkeys.sort()}),
      ...(!r.localFailure && r.unpaidBusyHotkeys.length && {unpaidBusyHotkeys:r.unpaidBusyHotkeys.sort()}),
      // Low coverage can still contain sound simultaneous evidence. A local verifier
      // failure or excessive dispatch skew compromises the whole sample.
      rates: r.localFailure || verified < 2 ? {} : r.rates,
      ...(!r.localFailure && verified >= 2 && r.cappedHotkeys.length > 0 && { cappedHotkeys: r.cappedHotkeys.sort() }),
      usable: !r.localFailure && verified >= 2 && verified * 3 >= r.eligible * 2,
      ...(!r.localFailure && verified >= 2 && verified * 3 < r.eligible * 2 && { partialVerified: true }),
    });
  }
}
