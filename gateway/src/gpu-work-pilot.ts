import { randomInt, randomUUID } from 'node:crypto';
import { GpuWorkVerifier, GPU_WORK_MAX_PEERS, GPU_WORK_MAX_PRODUCTS, GPU_WORK_BATCH, GPU_WORK_MS, type GpuWorkResult } from './gpu-work';
import type { Socket } from './hub';
import type { GpuEpochComparison } from './gpu-work-shadow';

export const CAPACITY_PILOT_VERSION = '0.2.5';
// Connectors 0.2.6 and 0.2.7 keep the 0.2.5 GPU worker, kernel and probe protocol.
export function supportsCapacityPilot(version: string | null | undefined) {
  return version === CAPACITY_PILOT_VERSION || version === '0.2.6' || version === '0.2.7';
}

export interface GpuCandidate { hotkey: string; socket: Socket; supportsWork: boolean; idle: boolean; paidBusy?: boolean; unpaidBusy?: boolean; declaredDevices?: number }

interface Member {
  hotkey: string;
  declaredDevices?: number;
  result?: GpuWorkResult;
  nonce?: string;
}

export interface GpuRoundReport {
  event: 'gpu_work_round'; target_version: string; missing_native_capability: number; round: string; model: string; observed_at: string; components_per_product: number; work_window_ms: number;
  status: 'measured' | 'inconclusive'; reason: string; eligible: number; capable: number; idle_capable: number; tested: number;
  capacity_only_shadow?: {scope: 'tested_hotkeys_this_gateway_model_round'; unit: 'fraction'; denominator_verified_batches_per_s: number};
  signed_epoch_comparison?: GpuEpochComparison;
  samples: {hotkey: string; declared_cuda_devices: number | null; status: string; products: number | null; products_per_s: number | null;
    share_of_tested_work: number | null; capacity_only_shadow_weight: number | null}[];
}

export function configureGpuWork(env: Record<string, string | undefined>): string | undefined {
  const mode = env.KITANI_GPU_WORK_MODE ?? 'off';
  if (mode === 'off') return;
  const model = env.KITANI_GPU_WORK_MODEL?.trim();
  if (mode !== 'observe' || !model || model.length > 200) throw Error('GPU work pilot needs observe mode and KITANI_GPU_WORK_MODEL');
  return model;
}

/** A bounded sample without replacement keeps every idle session eligible on a large network. */
function selectIdle(capable: GpuCandidate[]) {
  const idle = capable.filter(candidate => candidate.idle);
  const count = idle.length;
  if (count > GPU_WORK_MAX_PEERS) {
    for (let i = 0; i < GPU_WORK_MAX_PEERS; i++) {
      const j = randomInt(i, count);
      [idle[i], idle[j]] = [idle[j], idle[i]];
    }
    idle.length = GPU_WORK_MAX_PEERS;
  }
  return { count, selected: idle };
}

export function summarizeGpuWork(members: Member[], stopReason?: string) {
  let reason = stopReason ?? 'completed';
  if (!stopReason && (!members.length || members.some(m => m.result?.status !== 'verified'))) reason = 'incomplete_proofs';
  if (reason === 'completed' && members.some(m => m.result?.products === GPU_WORK_MAX_PRODUCTS)) reason = 'measurement_ceiling';
  if (reason === 'completed' && (new Set(members.map(m => m.hotkey)).size !== members.length ||
      members.some(({result}) => result!.batch !== GPU_WORK_BATCH || !Number.isSafeInteger(result!.products) ||
        result!.products <= 0 || result!.products > GPU_WORK_MAX_PRODUCTS ||
        !Number.isFinite(result!.elapsedMs) || result!.elapsedMs < GPU_WORK_MS))) reason = 'incomparable_samples';
  const samples = members.map(({hotkey, declaredDevices, result}) => {
    const verified = result?.status === 'verified';
    return {
      hotkey,
      declared_cuda_devices: declaredDevices ?? null,
      status: result?.status ?? 'unavailable',
      products: verified ? result.products : null,
      products_per_s: verified ? result.products * 1000 / result.elapsedMs : null,
      share_of_tested_work: null as number | null,
      capacity_only_shadow_weight: null as number | null,
    };
  });
  if (reason !== 'completed') return {reason, samples};
  const total = samples.reduce((sum, s) => sum + s.products_per_s!, 0);
  for (const s of samples) {
    const share = s.products_per_s! / total;
    s.capacity_only_shadow_weight = share;
    s.share_of_tested_work = share;
  }
  return {reason, samples, capacity_only_shadow: {
    scope: 'tested_hotkeys_this_gateway_model_round' as const, unit: 'fraction' as const, denominator_verified_batches_per_s: total,
  }};
}

/** Measurements and shares apply only to the concurrent sample. Unmeasured sessions never receive zeros. */
export class GpuWorkPilot {
  private verifier: GpuWorkVerifier<Socket>;
  private active?: {id: string; eligible: number; capable: number; idle: number; members: Map<Socket, Member>; interrupted: boolean};

  constructor(readonly model: string, private report: (r: GpuRoundReport) => void =
    r => console.info(JSON.stringify(r)), private now = Date.now) {
    this.verifier = new GpuWorkVerifier({onResult: (peer, result) => {
      const member = this.active?.members.get(peer);
      if (!member) return;
      member.result = result;
      if ([...this.active!.members.values()].every(m => m.result)) this.finish();
    }});
  }

  start(candidates: GpuCandidate[]): void {
    if (this.active) return;
    const capable = candidates.filter(c => c.supportsWork);
    const idle = selectIdle(capable);
    const members = new Map(idle.selected.map(c => [c.socket, {hotkey: c.hotkey, declaredDevices: c.declaredDevices} as Member]));
    this.active = {id: randomUUID(), eligible: candidates.length, capable: capable.length, idle: idle.count, members, interrupted: false};
    if (!members.size) {
      this.finish(capable.length === 0 ? 'no_capable_sessions' : 'cohort_busy');
      return;
    }
    for (const [socket, member] of members) {
      const nonce = this.verifier.begin(socket, f => { socket.send(JSON.stringify(f)); });
      if (!nonce) { this.interrupt(socket); return; }
      member.nonce = nonce;
    }
  }

  receive(socket: Socket, frame: unknown) { return this.verifier.receive(socket, frame); }

  interrupt(socket: Socket, _paidDispatch = false, _unpaidDispatch = false): void {
    const round = this.active;
    if (!round?.members.has(socket) || round.interrupted) return;
    round.interrupted = true;
    for (const [peer, member] of round.members) {
      if (!member.result && member.nonce) {
        try { peer.send(JSON.stringify({type:'gpu_work_cancel', nonce:member.nonce})); } catch {}
      }
      this.verifier.cancel(peer);
    }
    if (this.active) this.finish();
  }

  private finish(skipped?: string): void {
    const round = this.active!;
    this.active = undefined;
    const {reason, samples, capacity_only_shadow} = summarizeGpuWork([...round.members.values()],
      skipped ?? (round.interrupted ? 'serving_or_session_changed' : undefined));
    this.report({event:'gpu_work_round', target_version:CAPACITY_PILOT_VERSION, missing_native_capability:round.eligible-round.capable, model:this.model, round:round.id, observed_at:new Date(this.now()).toISOString(),
      components_per_product:GPU_WORK_BATCH, work_window_ms:GPU_WORK_MS,
      status:reason === 'completed' ? 'measured' : 'inconclusive', reason, eligible:round.eligible, capable:round.capable,
      idle_capable:round.idle, tested:samples.length, samples, ...(capacity_only_shadow && {capacity_only_shadow})});
  }
}
