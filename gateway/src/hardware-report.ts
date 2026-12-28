export const GPU_UUID = /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MATMUL_N = 4096;

// Judging a report

/** kfill from the checker: the GPU's input values, recomputed here to check sampled outputs. */
export function fillValue(seed: number, index: number) {
  let x = (Math.imul(index, 0x9E3779B1) ^ seed) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7FEB352D) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846CA68B) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return (x % 5) - 2;
}
export const seedsOf = (nonce: string) => [Buffer.from(nonce, 'hex').readUInt32LE(0), Buffer.from(nonce, 'hex').readUInt32LE(4)] as const;
/** C[row][col] of the checker's multiply: exact, since every term and partial sum is a small integer. */
export function expectedEntry(nonce: string, row: number, col: number, n = MATMUL_N) {
  const [a, b] = seedsOf(nonce);
  let sum = 0;
  for (let k = 0; k < n; k++) sum += fillValue(a, row * n + k) * fillValue(b, k * n + col);
  return sum;
}

interface GpuClass { name: string; match: RegExp; memoryGiB: number[] }
/** Marketed memory sizes per class. The reported total must be within 8% of one of them. */
export const GPU_CLASSES: GpuClass[] = [
  { name: 'b300', match: /\bb300\b/, memoryGiB: [268, 288] },
  { name: 'b200', match: /\bb200\b/, memoryGiB: [180, 192] },
  { name: 'h200', match: /\bh200\b/, memoryGiB: [141] },
  { name: 'h100', match: /\bh100\b/, memoryGiB: [80, 94, 96] },
  { name: 'gh200', match: /\bgh200\b/, memoryGiB: [96, 144] },
  { name: 'a100', match: /\ba100\b/, memoryGiB: [40, 80] },
  { name: 'rtxpro6000', match: /rtx pro 6000/, memoryGiB: [96] },
  // RTX PRO 5000 Blackwell: 48 GB and 72 GB editions ("NVIDIA RTX PRO 5000 Blackwell", "NVIDIA RTX PRO 5000 72GB Blackwell").
  { name: 'rtxpro5000', match: /rtx pro 5000/, memoryGiB: [48, 72] },
  { name: 'rtx6000ada', match: /rtx 6000 ada/, memoryGiB: [48] },
  { name: 'l40s', match: /\bl40s?\b/, memoryGiB: [48] },
  { name: 'a6000', match: /\ba6000\b/, memoryGiB: [48] },
  { name: 'rtx5090', match: /\b5090\b/, memoryGiB: [32] },
  { name: 'rtx4090', match: /\b4090\b/, memoryGiB: [24] },
  { name: 'rtx3090', match: /\b3090\b/, memoryGiB: [24] },
  { name: 'l4', match: /\bl4\b/, memoryGiB: [24] },
  { name: 'a10', match: /\ba10g?\b/, memoryGiB: [24] },
];
export const classOf = (name: string) => GPU_CLASSES.find(c => c.match.test(name.toLowerCase()));

/** Minimum multiply speed (TFLOP/s of the checker's simple kernel) per class. Calibrate from shadow
 *  results before activation; `*` applies to every class without its own floor. */
export type Floors = Record<string, number>;
export const DEFAULT_FLOORS: Floors = { '*': 0.2 };

export interface Sample { uuid: string; row: number; col: number }
// Operator logs only. Never persist process names in public GPU results or
// include paths, command lines, environment variables or process IDs.
function processLabel(name: unknown): string {
  return typeof name === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:+-]{0,62}$/.test(name) ? name : 'unknown';
}

export interface Verdict {
  foreignProcesses?: string[];
  ok: boolean; failures: string[]; warnings: string[]; zdrFailures: string[];
  gpus: { uuid: string; name: string; class: string | null; memory_gib: number; tflops: number | null; fill_gbps: number | null }[];
}

// The gateway, not a miner-supplied severity, decides whether a finding is actionable.
// A proxy or listening socket may be required for serving; neither proves content capture.
const ZDR_REVIEW_CODES = new Set(['proxy_process', 'extra_listener']);
const ZDR_INFORMATION_CODES = new Set(['inference_env_unreadable', 'process_traced']);

// The signed device count is capped at 16. Containers may also see unrelated
// host devices. Reject the whole report on overflow, never truncate evidence.
export const MAX_DEVICES = 64;
export const MAX_SAMPLES = MAX_DEVICES * 8;
export const failed = (code: string): Verdict => ({ ok: false, failures: [code], warnings: [], zdrFailures: [], gpus: [] });

export function reportError(r: any, nonce: string): string | undefined {
  if (!r || r.type !== 'report' || r.nonce !== nonce) return 'bad_report';
  for (const key of ['nvml', 'procfs', 'cuda', 'proofs', 'gpu_processes', 'zdr']) {
    const entries = r[key];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) return 'bad_report';
    const limit = key === 'gpu_processes' ? 4096 : key === 'zdr' ? 1024 : MAX_DEVICES;
    if (entries.length > limit) return 'report_too_large';
  }
  let processes = 0;
  for (const gpu of r.nvml ?? []) {
    if (!gpu || typeof gpu.uuid !== 'string' || typeof gpu.name !== 'string') return 'bad_report';
    if (gpu.uuid.length > 128 || gpu.name.length > 256) return 'report_too_large';
    if (gpu.processes === undefined) continue;
    if (!Array.isArray(gpu.processes)) return 'bad_report';
    processes += gpu.processes.length;
    // The checker merges two NVML lists of at most 64 processes each.
    if (gpu.processes.length > 128 || processes > 4096) return 'report_too_large';
    if (gpu.processes.some((p: any) => !Number.isSafeInteger(p?.pid))) return 'bad_report';
  }
  for (const proof of r.proofs ?? []) {
    if (typeof proof?.uuid !== 'string' || (proof.error !== undefined && typeof proof.error !== 'string')) return 'bad_report';
    if (proof.uuid.length > 128 || (proof.error?.length ?? 0) > 256) return 'report_too_large';
  }
  return undefined;
}

// Preserve the first row AND multiplicity. An overwritten duplicate must
// never satisfy the independent UUID and PCI bus identity checks.
function indexBy(rows: any[], key: 'uuid' | 'bus' | 'pid') {
  const index = new Map<unknown, { row: any; count: number }>();
  for (const row of rows) {
    const id = row?.[key], found = index.get(id);
    if (found) found.count++;
    else index.set(id, { row, count: 1 });
  }
  return index;
}

function identityIndex(rows: any[]) {
  const uuids = indexBy(rows, 'uuid'), buses = indexBy(rows, 'bus');
  return (uuid: string, bus: string) => {
    const u = uuids.get(uuid), b = buses.get(bus);
    return u?.count === 1 && b?.count === 1 && u.row === b.row ? u.row : undefined;
  };
}

export function evaluate(report: any, ctx: {
  nonce: string; zdr: boolean; idle: boolean; claimed: string[]; declaredDevices?: number;
  samples: Sample[]; values: unknown[]; floors?: Floors;
}): Verdict {
  const failures = new Set<string>(), warnings = new Set<string>(), zdr = new Set<string>();
  const gpus: Verdict['gpus'] = [];
  const foreign = new Set<string>();
  const done = () => ({ ok: failures.size === 0 && (!ctx.zdr || zdr.size === 0), failures: [...failures, ...(ctx.zdr ? [...zdr].map(z => 'zdr:' + z) : [])],
    warnings: [...warnings], zdrFailures: [...zdr], gpus,
    ...(foreign.size ? { foreignProcesses: [...foreign] } : {}) });
  const error = reportError(report, ctx.nonce);
  if (error) return failed(error);
  if (ctx.samples.length > MAX_SAMPLES || ctx.values.length > MAX_SAMPLES || ctx.claimed.length > MAX_DEVICES)
    return failed('report_too_large');
  const nvml: any[] = Array.isArray(report.nvml) ? report.nvml : [], procfs: any[] = Array.isArray(report.procfs) ? report.procfs : [];
  const cuda: any[] = Array.isArray(report.cuda) ? report.cuda : [], proofs: any[] = Array.isArray(report.proofs) ? report.proofs : [];
  if (!nvml.length) failures.add('nvml_unavailable');
  if (!procfs.length) failures.add('procfs_unavailable');
  if (!cuda.length) failures.add('cuda_unavailable');
  if (failures.size) return done();
  const claimed = ctx.claimed.length ? ctx.claimed : nvml.map(g => String(g.uuid));
  const claimedIds = new Set(claimed), sampled = new Set(ctx.samples.map(s => s.uuid));
  const byUuid = indexBy(nvml, 'uuid'), byBus = indexBy(nvml, 'bus');
  const procDevice = identityIndex(procfs), cudaDevice = identityIndex(cuda);
  const proofIndex = indexBy(proofs, 'uuid'), processes = indexBy(report.gpu_processes ?? [], 'pid');
  for (const [pid, entry] of processes) {
    if (!Number.isSafeInteger(pid) || entry.count !== 1) return failed('bad_report');
  }
  if (claimedIds.size !== claimed.length) failures.add('duplicate_gpu');
  if (ctx.declaredDevices !== undefined && claimed.length < ctx.declaredDevices) failures.add('fewer_gpus_than_declared');
  const samplesOk = ctx.samples.every((s, i) => !claimedIds.has(s.uuid) || ctx.values[i] === expectedEntry(ctx.nonce, s.row, s.col));
  if (!samplesOk) failures.add('matmul_wrong');
  const floors = { ...DEFAULT_FLOORS, ...ctx.floors };
  for (const uuid of claimed) {
    // Containers may expose one GPU through NVML/CUDA but host-wide /proc entries. Only
    // claimed devices must agree, and no other entry may contradict their UUID or bus.
    const matches = byUuid.get(uuid);
    if (!matches) { failures.add('claimed_gpu_missing'); continue; }
    if (matches.count !== 1) { failures.add('duplicate_gpu'); continue; }
    const g = matches.row;
    if (!GPU_UUID.test(uuid) || typeof g.bus !== 'string' || !/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(g.bus)) {
      failures.add('gpu_identity_invalid'); continue;
    }
    if (byBus.get(g.bus)?.count !== 1) failures.add('duplicate_gpu');
    if (procDevice(uuid, g.bus)?.model !== g.name) failures.add('procfs_nvml_mismatch');
    if (!cudaDevice(uuid, g.bus)) failures.add('cuda_nvml_mismatch');
    if (g.mig || g.mig_pending) failures.add('mig_enabled');
    const cls = classOf(String(g.name)), gib = Number(g.memory_total) / 2 ** 30;
    if (!cls) warnings.add('unknown_class');
    else if (!cls.memoryGiB.some(m => Math.abs(gib - m) / m <= 0.08)) failures.add('memory_mismatch');
    const procs: any[] = Array.isArray(g.processes) ? g.processes : [];
    const kinds = procs.map(p => processes.get(p.pid)?.row);
    if (kinds.filter(k => k?.inference).length > 1) failures.add('gpu_shared');
    for (const k of kinds) {
      if (!k || k.inference || k.miner === true) continue;
      warnings.add('foreign_gpu_process');
      zdr.add('foreign_gpu_process');
      if (foreign.size < 8) foreign.add(processLabel(k.name));
    }
    if (procs.length && procs.every(p => Number.isFinite(p.used))) {
      const unaccounted = Number(g.memory_used) - procs.reduce((a, p) => a + Number(p.used), 0);
      if (unaccounted > Math.max(2 * 2 ** 30, 0.05 * Number(g.memory_total))) { warnings.add('unaccounted_vram'); zdr.add('unaccounted_vram'); }
    }
    const matchingProofs = proofIndex.get(uuid);
    if (matchingProofs && matchingProofs.count > 1) failures.add('duplicate_gpu_proof');
    const proof = matchingProofs?.row;
    let tflops: number | null = null, fill: number | null = null;
    if (!proof || proof.error || !(proof.matmul_seconds > 0) || proof.n !== MATMUL_N) failures.add('proof_failed' + (proof?.error ? ':' + String(proof.error).replace(/[^a-z_]/g, '').slice(0, 40) : ''));
    else {
      tflops = 2 * MATMUL_N ** 3 / proof.matmul_seconds / 1e12;
      fill = proof.fill_seconds > 0 ? proof.filled / proof.fill_seconds / 1e9 : null;
      if (!sampled.has(uuid)) failures.add('matmul_unsampled');
      const floor = (cls && floors[cls.name]) ?? floors['*'] ?? 0;
      if (!ctx.idle) warnings.add('busy_timing');
      else if (tflops < floor) failures.add('below_class');
    }
    gpus.push({ uuid, name: String(g.name), class: cls?.name ?? null, memory_gib: Math.round(gib * 10) / 10, tflops, fill_gbps: fill });
  }
  if (ctx.zdr) {
    if (!Array.isArray(report.zdr)) zdr.add('zdr_scan_missing');
    for (const f of Array.isArray(report.zdr) ? report.zdr : []) {
      const code = f?.code;
      if (typeof code !== 'string' || !/^[a-z_]{1,64}$/.test(code)) { zdr.add('invalid_zdr_finding'); continue; }
      if (code === 'foreign_gpu_process' && foreign.size < 8) foreign.add(processLabel(f.tool));
      if (ZDR_REVIEW_CODES.has(code) || ZDR_INFORMATION_CODES.has(code)) warnings.add(code);
      else zdr.add(code); // Capture, logging and other failures cannot be downgraded by severity.
    }
  }
  return done();
}

/** Output entries to check: chosen after the multiply, several per proven GPU. */
export function pickSamples(uuids: string[], perGpu = 8, random = Math.random): Sample[] {
  return uuids.flatMap(uuid => Array.from({ length: perGpu }, () => ({ uuid, row: Math.floor(random() * MATMUL_N), col: Math.floor(random() * MATMUL_N) })));
}
