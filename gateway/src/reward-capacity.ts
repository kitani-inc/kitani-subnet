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
    localFailure: boolean;
    sending: boolean;
  };
  private verifier = new GpuWorkVerifier<Socket>({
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
    if (
      candidates.length > 256 ||
      !ready.length ||
      new Set(candidates.map((c) => c.hotkey)).size !== candidates.length
    ) {
      this.save({ started, eligible: candidates.length, attempted: 0, usable: false, rates: {},
        ...(!ready.length && busyHotkeys.length && candidates.length <= 256 && {busyHotkeys}) });
      return;
    }
    const pending = new Map(ready.map((c) => [c.socket, c.hotkey]));
    this.active = {
      started,
      eligible: candidates.length,
      attempted: ready.length,
      pending,
      rates: {},
      cappedHotkeys: [], busyHotkeys,
      localFailure: false,
      sending: true,
    };
    const round = this.active;
    for (const { socket } of ready) {
      try {
        if (!this.verifier.begin(socket, (f) => socket.send(JSON.stringify(f)))) {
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
  interrupt(socket: Socket, paidDispatch = false) {
    const round = this.active;
    const key = round?.pending.get(socket);
    // Capture only gateway preemption of an outstanding challenge, before
    // cancel() synchronously completes it. A prior unavailable stays a miss.
    if (paidDispatch && round && key && this.now() - round.started < GPU_WORK_MS)
      round.busyHotkeys.push(key);
    const nonce = this.verifier.cancel(socket);
    if (nonce) {
      try {
        socket.send(JSON.stringify({ type: 'gpu_work_cancel', nonce }));
      } catch {
        /* The peer may have disconnected. Its sample has already been discarded. */
      }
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
      // Low coverage can still contain sound simultaneous evidence. A local verifier
      // failure or excessive dispatch skew compromises the whole sample.
      rates: r.localFailure || verified < 2 ? {} : r.rates,
      ...(!r.localFailure && verified >= 2 && r.cappedHotkeys.length > 0 && { cappedHotkeys: r.cappedHotkeys.sort() }),
      usable: !r.localFailure && verified >= 2 && verified * 3 >= r.eligible * 2,
      ...(!r.localFailure && verified >= 2 && verified * 3 < r.eligible * 2 && { partialVerified: true }),
    });
  }
}
