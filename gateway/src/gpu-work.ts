import { createHash, randomBytes, randomInt } from 'node:crypto';
import { checkGpuWork, GPU_WORK_DIMENSION, type CellCheck } from './gpu-work-math';

export { GPU_WORK_DIMENSION };
export const GPU_WORK_BATCH = 48;
export const GPU_WORK_MAX_PRODUCTS = 128;
export const GPU_WORK_MS = 3000;
export const GPU_WORK_MAX_PEERS = 32;
const COMMIT_MS = GPU_WORK_MS + 750, OPEN_MS = 20_000;
const ROWS = 2, COLUMNS = 8, DEPTH = Math.log2(GPU_WORK_DIMENSION);
const ROW_BYTES = 2 * GPU_WORK_DIMENSION;

export type GpuWorkOutbound =
  | { type: 'gpu_work_challenge'; v: 1; nonce: string; dimension: number; batch: number; max_products: number; work_ms: number }
  | { type: 'gpu_work_open'; nonce: string; rows: number[][] };
export interface GpuWorkResult {
  nonce: string;
  localFailure?: boolean;
  batch: number;
  status: 'verified' | 'unavailable' | 'invalid' | 'timeout';
  products: number;
  /** Gateway clock from challenge to commitment, with a floor of one full work window. */
  elapsedMs: number;
}
interface Openings { progressAt: number; roots: string[]; rows: number[][]; checks: CellCheck[]; elapsedMs: number }
interface Round {
  nonce: string; start: number; deadline: number; timer: ReturnType<typeof setTimeout>;
  send: (frame: GpuWorkOutbound) => void; openings?: Openings; checking?: AbortController;
}

function digestHex(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}
const sha256 = (value: Buffer) => createHash('sha256').update(value).digest();

/** Select distinct indices uniformly. Sampling without replacement also covers the final index. */
function sample(count: number): number[] {
  const selected = new Set<number>();
  for (let i = GPU_WORK_DIMENSION - count; i < GPU_WORK_DIMENSION; i++) {
    const j = randomInt(i + 1);
    selected.add(selected.has(j) ? i : j);
  }
  return [...selected];
}

function openRow(product: number, row: number, root: string, data: unknown, path: unknown): CellCheck | null {
  if (typeof data !== 'string' || data.length !== Math.ceil(ROW_BYTES / 3) * 4 ||
      !Array.isArray(path) || path.length !== DEPTH || !path.every(digestHex)) return null;
  const output = Buffer.from(data, 'base64');
  if (output.length !== ROW_BYTES || output.toString('base64') !== data) return null;
  let hash = sha256(output), index = row;
  for (const sibling of path) {
    const other = Buffer.from(sibling, 'hex');
    hash = sha256(Buffer.concat(index % 2 ? [other, hash] : [hash, other]));
    index = Math.floor(index / 2);
  }
  if (hash.toString('hex') !== root) return null;
  // Columns stay private, sampled only after a correctly committed row has been opened.
  const columns = sample(COLUMNS);
  return { product, row, columns, values: columns.map(col => output.readUInt16LE(2 * col)) };
}

export class GpuWorkVerifier<Peer extends object = object> {
  private active = new Map<Peer, Round>();
  private now: () => number;
  private batch: number;
  constructor(private options: {
    onResult: (peer: Peer, result: GpuWorkResult) => void;
    now?: () => number;
    batch?: number;
    maxPeers?: number;
    verificationMs?: number;
  }) {
    this.now = options.now ?? (() => performance.now());
    this.batch = options.batch ?? GPU_WORK_BATCH;
    if (![32, 48, 64].includes(this.batch)) throw Error('Invalid GPU work batch');
  }

  begin(peer: Peer, send: (frame: GpuWorkOutbound) => void): string | null {
    if (this.active.has(peer) || this.active.size >= (this.options.maxPeers ?? GPU_WORK_MAX_PEERS)) return null;
    const nonce = randomBytes(32).toString('hex'), start = this.now();
    const timer = setTimeout(() => this.finish(peer, 'timeout'), COMMIT_MS);
    timer.unref();
    this.active.set(peer, { nonce, start, deadline: start + COMMIT_MS, timer, send });
    try {
      send({ type: 'gpu_work_challenge', v: 1, nonce, dimension: GPU_WORK_DIMENSION, batch: this.batch,
        max_products: GPU_WORK_MAX_PRODUCTS, work_ms: GPU_WORK_MS });
    } catch { this.finish(peer, 'unavailable'); }
    return nonce;
  }

  // Local checks need no miner resources. Only a timely commitment with
  // recent opening progress can extend paid preemption beyond active work.
  preemption(peer: Peer) {
    const r = this.active.get(peer);
    if (!r) return;
    if (r.checking) return 'checking';
    const now = this.now();
    if (now < r.start || now >= r.deadline) return;
    if (!r.openings) return now-r.start < GPU_WORK_MS ? 'working' : undefined;
    if (now >= r.openings.progressAt && now-r.openings.progressAt < 1500) return 'opening';
  }

  cancel(peer: Peer): string | undefined {
    const nonce = this.active.get(peer)?.nonce;
    this.finish(peer, 'unavailable');
    return nonce;
  }

  private finish(peer: Peer, status: GpuWorkResult['status'], localFailure=false): void {
    const round = this.active.get(peer);
    if (!round) return;
    clearTimeout(round.timer);
    this.active.delete(peer);
    round.checking?.abort();
    this.options.onResult(peer, { nonce: round.nonce, status, ...(localFailure && {localFailure}), batch: this.batch,
      products: status === 'verified' ? round.openings!.roots.length : 0,
      elapsedMs: round.openings?.elapsedMs ?? Math.max(GPU_WORK_MS, this.now() - round.start) });
  }

  private chooseRows(count: number): number[][] {
    return Array.from({ length: count }, () => sample(ROWS));
  }

  /** Each peer may answer only its own fresh challenge. Stale frames never consume a new round. */
  receive(peer: Peer, frame: unknown): boolean {
    if (!frame || typeof frame !== 'object' || !('type' in frame)) return false;
    const f = frame as Record<string, unknown>;
    if (f.type !== 'gpu_work_unavailable' && f.type !== 'gpu_work_commit' && f.type !== 'gpu_work_row') return false;
    const round = this.active.get(peer);
    if (!round || f.nonce !== round.nonce) return true;
    const now = this.now();
    if (now >= round.deadline) { this.finish(peer, round.checking ? 'unavailable' : 'timeout', !!round.checking); return true; }
    if (round.checking) return true;
    const fields = f.type === 'gpu_work_row' ? ['product', 'row', 'data', 'path'] : f.type === 'gpu_work_commit' ? ['roots'] : [];
    if (Object.keys(f).some(k => k !== 'nonce' && k !== 'type' && !fields.includes(k))) {
      this.finish(peer, 'invalid');
      return true;
    }
    if (f.type === 'gpu_work_unavailable') { this.finish(peer, 'unavailable'); return true; }
    if (f.type === 'gpu_work_commit') {
      if (round.openings || !Array.isArray(f.roots) || f.roots.length > GPU_WORK_MAX_PRODUCTS || !f.roots.every(digestHex)) {
        this.finish(peer, 'invalid');
        return true;
      }
      if (!f.roots.length) { this.finish(peer, 'unavailable'); return true; }
      const rows = this.chooseRows(f.roots.length);
      round.openings = { progressAt: now, roots: [...f.roots], rows, checks: [], elapsedMs: Math.max(GPU_WORK_MS, now - round.start) };
      round.deadline = now + OPEN_MS;
      clearTimeout(round.timer);
      round.timer = setTimeout(() => this.finish(peer, 'timeout'), OPEN_MS);
      round.timer.unref();
      try { round.send({ type: 'gpu_work_open', nonce: round.nonce, rows }); }
      catch { this.finish(peer, 'unavailable'); }
      return true;
    }
    const open = round.openings;
    if (!open) { this.finish(peer, 'invalid'); return true; }
    const product = Math.floor(open.checks.length / ROWS), row = open.rows[product][open.checks.length % ROWS];
    const check = f.product === product && f.row === row ? openRow(product, row, open.roots[product], f.data, f.path) : null;
    if (!check) { this.finish(peer, 'invalid'); return true; }
    open.checks.push(check);
    open.progressAt = now;
    if (open.checks.length === open.roots.length * ROWS) {
      // All transmitted openings arrived on time. Local CPU delay cannot make a miner late.
      clearTimeout(round.timer);
      const verificationMs = this.options.verificationMs ?? 60_000;
      round.deadline = this.now() + verificationMs;
      round.timer = setTimeout(() => this.finish(peer, 'unavailable',true), verificationMs);
      round.timer.unref();
      round.checking = new AbortController();
      void checkGpuWork({ nonce: round.nonce, batch: this.batch, checks: open.checks }, round.checking.signal, this.options.maxPeers).then(valid => {
        if (this.active.get(peer) === round)
          this.finish(peer, valid === null || this.now() >= round.deadline ? 'unavailable' : valid ? 'verified' : 'invalid', valid===null || this.now()>=round.deadline);
      });
    }
    return true;
  }
}
