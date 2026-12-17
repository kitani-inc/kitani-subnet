/**
 * SSH hardware verification for SN132 miners (docs/HARDWARE.md).
 *
 * A miner registers an SSH login (host, port, non-root user) with a message signed by its hotkey and
 * authorises Kitani's checker key on that user, from Kitani's published checker sources only. At random times, and when
 * the address or advertised capacity changes, the gateway uploads hwcheck/kitani_hwcheck.py, checks the
 * hash the box reports, runs it with an empty environment, deletes it, and judges the report here:
 * the GPUs must agree across /proc, NVML and CUDA, MIG must be off, each GPU UUID belongs to one hotkey
 * subnet-wide, and a nonce-seeded matrix multiply must return exact results at the GPU class's speed.
 * ZDR miners are also scanned for capture, tracing, proxies, request logging, foreign GPU processes and
 * other logins.
 *
 * Limits: the check runs as a non-root user on a machine the miner controls. Root, a hypervisor, a
 * patched driver, kernel or interpreter, or a container boundary can hide processes or forge answers.
 * Passing raises the cost of cheating; it does not prove honesty.
 */
import type { SQL } from 'bun';
import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { mkdirSync, rmSync } from 'node:fs';
import { signatureVerify, decodeAddress } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { ready, validHotkey } from './identity';

export type HardwareMode = 'off' | 'shadow' | 'active';
export const CHECKER_PATH = join(import.meta.dir, '../hwcheck/kitani_hwcheck.py');
export const MATMUL_N = 4096;
const REGISTRATION_TTL_MS = 10 * 60_000;
/** A GPU claim lapses after this long without a check from its hotkey, so hardware can move. */
export const CLAIM_IDLE_DAYS = 7;

// ------------------------------------------------------------------------------------------------
// Registration

export interface Registration {
  hotkey: string; host: string; port: number; user: string;
  inference_port: number | null;
  /** GPU UUIDs this hotkey serves with; empty = every GPU the login can see. */
  gpus: string[];
  issued_at: number;
  signature: string;
}

export const registrationMessage = (r: Omit<Registration, 'signature'>) =>
  `kitani-subnet/v1/hardware|${r.hotkey}|${r.host}|${r.port}|${r.user}|${r.inference_port ?? ''}|${r.gpus.join(',')}|${r.issued_at}`;

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const GPU_UUID = /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class RegistrationError extends Error {}

/** Parse and verify a registration body. The hotkey signs every field, including a fresh timestamp. */
export async function verifyRegistration(body: any, now = Date.now()): Promise<Registration> {
  const fail = (m: string): never => { throw new RegistrationError(m); };
  if (!body || typeof body !== 'object') fail('invalid body');
  const { hotkey, host, port, user, inference_port = null, gpus = [], issued_at, signature } = body;
  if (typeof hotkey !== 'string' || !validHotkey(hotkey)) fail('invalid hotkey');
  if (typeof host !== 'string' || !(isIP(host) || HOSTNAME.test(host))) fail('host must be an IP address or a DNS name');
  if (isIP(host) && !publicAddress(host)) fail('host must be a public address');
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('invalid port');
  if (typeof user !== 'string' || !USER.test(user) || user === 'root') fail('user must be a non-root login name');
  if (inference_port !== null && (!Number.isInteger(inference_port) || inference_port < 1 || inference_port > 65535)) fail('invalid inference_port');
  if (!Array.isArray(gpus) || gpus.length > 16 || gpus.some((g: unknown) => typeof g !== 'string' || !GPU_UUID.test(g)) || new Set(gpus).size !== gpus.length)
    fail('gpus must be distinct GPU UUIDs (GPU-xxxxxxxx-...)');
  if (!Number.isSafeInteger(issued_at) || issued_at > now + 60_000 || now - issued_at > REGISTRATION_TTL_MS) fail('issued_at must be within the last 10 minutes');
  if (typeof signature !== 'string' || !/^(0x)?[0-9a-f]{128}$/.test(signature)) fail('invalid signature');
  const r = { hotkey, host: host.toLowerCase(), port, user, inference_port, gpus, issued_at } as Omit<Registration, 'signature'>;
  await ready;
  let valid = false;
  try {
    const v = signatureVerify(registrationMessage({ ...r, host }), signature.startsWith('0x') ? signature : '0x' + signature, u8aToHex(decodeAddress(hotkey)));
    valid = v.isValid && v.crypto === 'sr25519';
  } catch { valid = false; }
  if (!valid) fail('bad signature');
  return { ...r, signature };
}

// Numeric matching also catches expanded IPv6 and hexadecimal IPv4-mapped spellings.
const nonPublic = new BlockList();
for (const [ip, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) nonPublic.addSubnet(ip, prefix, 'ipv4');
nonPublic.addSubnet('2001:db8::', 32, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const mappedV4 = new BlockList();
mappedV4.addSubnet('::ffff:0:0', 96, 'ipv6');

/** Only public unicast addresses: the gateway must never be pointed into its own network. */
export function publicAddress(ip: string): boolean {
  const version = isIP(ip);
  if (!version || ip.includes('%')) return false;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  if (nonPublic.check(ip, family)) return false;
  return version === 4 || globalV6.check(ip, 'ipv6') || mappedV4.check(ip, 'ipv6');
}

/** Resolve once and pin the address, so DNS cannot be switched to an internal one mid-check. */
export async function resolvePublic(host: string): Promise<string> {
  if (isIP(host)) { if (!publicAddress(host)) throw new Error('not_public'); return host; }
  const all = await lookup(host, { all: true });
  if (!all.length || all.some(a => !publicAddress(a.address))) throw new Error('not_public');
  return all[0]!.address;
}

// ------------------------------------------------------------------------------------------------
// The checker program and the exact remote command

export async function loadChecker(path = CHECKER_PATH) {
  const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** The whole remote command. Published verbatim in docs/HARDWARE.md. */
export function remoteCommand(checker: Buffer, args: string[]) {
  for (const a of args) if (!/^[A-Za-z0-9=,._:-]+$/.test(a)) throw new Error('unsafe checker argument');
  return [
    'set -eu', 'umask 077', 'd=$(mktemp -d)', "trap 'rm -rf \"$d\"' EXIT",
    `printf %s '${checker.toString('base64')}' | base64 -d > "$d/k.py"`,
    'sha256sum "$d/k.py" | cut -c1-64',
    `env -i PATH=/usr/local/bin:/usr/bin:/bin python3 -I "$d/k.py" ${args.join(' ')}`,
  ].join('; ');
}

// ------------------------------------------------------------------------------------------------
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
  if (!report || report.type !== 'report' || report.nonce !== ctx.nonce) { failures.add('bad_report'); return done(); }
  const nvml: any[] = Array.isArray(report.nvml) ? report.nvml : [], procfs: any[] = Array.isArray(report.procfs) ? report.procfs : [];
  const cuda: any[] = Array.isArray(report.cuda) ? report.cuda : [], proofs: any[] = Array.isArray(report.proofs) ? report.proofs : [];
  if (!nvml.length) failures.add('nvml_unavailable');
  if (!procfs.length) failures.add('procfs_unavailable');
  if (!cuda.length) failures.add('cuda_unavailable');
  if (failures.size) return done();
  const claimed = ctx.claimed.length ? ctx.claimed : nvml.map(g => String(g.uuid));
  if (new Set(claimed).size !== claimed.length) failures.add('duplicate_gpu');
  if (ctx.declaredDevices !== undefined && claimed.length < ctx.declaredDevices) failures.add('fewer_gpus_than_declared');
  const samplesOk = ctx.samples.every((s, i) => !claimed.includes(s.uuid) || ctx.values[i] === expectedEntry(ctx.nonce, s.row, s.col));
  if (!samplesOk) failures.add('matmul_wrong');
  const floors = { ...DEFAULT_FLOORS, ...ctx.floors };
  for (const uuid of claimed) {
    // Containers may expose one GPU through NVML/CUDA but host-wide /proc entries. Only
    // claimed devices must agree, and no other entry may contradict their UUID or bus.
    const matches = nvml.filter(x => x?.uuid === uuid);
    if (!matches.length) { failures.add('claimed_gpu_missing'); continue; }
    if (matches.length !== 1) { failures.add('duplicate_gpu'); continue; }
    const g = matches[0];
    if (!GPU_UUID.test(uuid) || typeof g.bus !== 'string' || !/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(g.bus)) {
      failures.add('gpu_identity_invalid'); continue;
    }
    if (nvml.filter(x => x?.bus === g.bus).length !== 1) failures.add('duplicate_gpu');
    const kernel = procfs.filter(x => x?.uuid === uuid || x?.bus === g.bus);
    const device = cuda.filter(x => x?.uuid === uuid || x?.bus === g.bus);
    if (kernel.length !== 1 || kernel[0].uuid !== uuid || kernel[0].bus !== g.bus || kernel[0].model !== g.name)
      failures.add('procfs_nvml_mismatch');
    if (device.length !== 1 || device[0].uuid !== uuid || device[0].bus !== g.bus)
      failures.add('cuda_nvml_mismatch');
    if (g.mig || g.mig_pending) failures.add('mig_enabled');
    const cls = classOf(String(g.name)), gib = Number(g.memory_total) / 2 ** 30;
    if (!cls) warnings.add('unknown_class');
    else if (!cls.memoryGiB.some(m => Math.abs(gib - m) / m <= 0.08)) failures.add('memory_mismatch');
    const procs: any[] = Array.isArray(g.processes) ? g.processes : [];
    const kinds = procs.map(p => (report.gpu_processes ?? []).find((q: any) => q.pid === p.pid));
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
    const matchingProofs = proofs.filter(p => p?.uuid === uuid);
    if (matchingProofs.length > 1) failures.add('duplicate_gpu_proof');
    const proof = matchingProofs[0];
    let tflops: number | null = null, fill: number | null = null;
    if (!proof || proof.error || !(proof.matmul_seconds > 0) || proof.n !== MATMUL_N) failures.add('proof_failed' + (proof?.error ? ':' + String(proof.error).replace(/[^a-z_]/g, '').slice(0, 40) : ''));
    else {
      tflops = 2 * MATMUL_N ** 3 / proof.matmul_seconds / 1e12;
      fill = proof.fill_seconds > 0 ? proof.filled / proof.fill_seconds / 1e9 : null;
      if (!ctx.samples.some(s => s.uuid === uuid)) failures.add('matmul_unsampled');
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

// ------------------------------------------------------------------------------------------------
// Database

export class HardwareStore {
  constructor(private sql: SQL) {}

  async register(r: Registration) {
    const [row] = await this.sql`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,inference_port,gpus,signed_at,signature)
      VALUES(${r.hotkey},${r.host},${r.port},${r.user},${r.inference_port},${r.gpus.join(',')},${new Date(r.issued_at)},${r.signature})
      ON CONFLICT(hotkey) DO UPDATE SET host=EXCLUDED.host,port=EXCLUDED.port,login=EXCLUDED.login,inference_port=EXCLUDED.inference_port,
        gpus=EXCLUDED.gpus,signed_at=EXCLUDED.signed_at,signature=EXCLUDED.signature,registered_at=now()
      WHERE subnet_hardware_hosts.signed_at < EXCLUDED.signed_at
      RETURNING hotkey`;
    return !!row;
  }

  async hosts(): Promise<{ hotkey: string; host: string; port: number; login: string; inference_port: number | null; gpus: string[]; registered_at: Date }[]> {
    return (await this.sql`SELECT hotkey,host,port,login,inference_port,gpus,registered_at FROM subnet_hardware_hosts`).map((r: any) => ({
      ...r, port: Number(r.port), inference_port: r.inference_port === null ? null : Number(r.inference_port),
      gpus: String(r.gpus ?? '').split(',').filter(Boolean) }));
  }

  /** Claim GPU UUIDs for a hotkey. Returns the UUIDs another hotkey already holds (nothing is claimed then). */
  async claim(hotkey: string, uuids: string[], activeSsh = false): Promise<string[]> {
    return this.sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(132053, 0)`;
      const held = (await tx`SELECT uuid FROM subnet_gpu_claims old WHERE hotkey<>${hotkey}
        AND last_seen > now() - make_interval(days => ${CLAIM_IDLE_DAYS})
        -- A released rental may change hands before the seven-day timeout.
        -- Only a fresh active SSH proof can take over an idle claim. Require
        -- two later passes on other hardware, separated by at least an hour.
        AND NOT (${activeSsh}::boolean AND old.last_seen <= now()-interval '24 hours'
          AND (SELECT max(r.checked_at)-min(r.checked_at) >= interval '1 hour'
               FROM subnet_hardware_results r
               WHERE r.hotkey=old.hotkey AND r.mode='active' AND r.ok
                 AND r.checked_at>old.last_seen AND r.checked_at<=now()
                 AND jsonb_array_length(r.gpus)>0
                 AND NOT EXISTS (SELECT FROM jsonb_array_elements(r.gpus) g
                   WHERE g->>'uuid' IS NULL OR g->>'uuid'=old.uuid)) IS TRUE)
        AND uuid IN (SELECT jsonb_array_elements_text(${JSON.stringify(uuids)}::text::jsonb))`).map((r: any) => String(r.uuid));
      if (held.length) return held;
      await tx`INSERT INTO subnet_gpu_claims(uuid,hotkey)
        SELECT u, ${hotkey} FROM jsonb_array_elements_text(${JSON.stringify(uuids)}::text::jsonb) AS u
        ON CONFLICT(uuid) DO UPDATE SET hotkey=EXCLUDED.hotkey, last_seen=now(),
          claimed_at=CASE WHEN subnet_gpu_claims.hotkey=EXCLUDED.hotkey THEN subnet_gpu_claims.claimed_at ELSE now() END`;
      return [];
    });
  }

  async record(hotkey: string, mode: HardwareMode, v: Verdict, trigger: string) {
    await this.sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,failures,warnings,gpus,trigger)
      VALUES(${hotkey},${mode},${v.ok},${v.failures.join(',')},${v.warnings.join(',')},${JSON.stringify(v.gpus)}::text::jsonb,${trigger})`;
  }

  async latest(hotkey: string) {
    const [row] = await this.sql`SELECT mode,ok,failures,warnings,gpus,checked_at FROM subnet_hardware_results
      WHERE hotkey=${hotkey} ORDER BY checked_at DESC LIMIT 1`;
    return row ? { mode: row.mode, ok: row.ok, failures: String(row.failures).split(',').filter(Boolean),
      warnings: String(row.warnings).split(',').filter(Boolean), gpus: row.gpus, checked_at: row.checked_at } : null;
  }

  /** Hotkeys with a passing active SSH check in [from, to): the rest are gated once verification is
   *  required. TEE attestation results (trigger 'tee') never count: SSH is required on every tier. */
  async passed(from: Date, to: Date): Promise<Set<string>> {
    return new Set((await this.sql`SELECT DISTINCT hotkey FROM subnet_hardware_results
      WHERE ok AND mode='active' AND trigger <> 'tee' AND checked_at >= ${from} AND checked_at < ${to}`).map((r: any) => String(r.hotkey)));
  }

  /** A ZDR miner that fails the integrity scan loses ZDR routing until an operator clears the hold. */
  async revokeZdr(hotkey: string) {
    await this.sql`UPDATE subnet_zdr_providers SET enabled=false, operator_blocked=true, updated_at=now() WHERE hotkey=${hotkey}`;
  }
}

// ------------------------------------------------------------------------------------------------
// Transport

export interface Target { ip: string; port: number; user: string; hotkey: string }
export interface Runner {
  /** Run `command` on the target. `reply` sees each stdout line and may return one line for stdin. */
  run(target: Target, command: string, reply: (line: string) => string | undefined, timeoutMs: number): Promise<string[]>;
}

/** The system OpenSSH client: key-only, no agent, no forwarding, no pty, host key pinned per hotkey on
 *  first contact (a re-registration clears the pin). */
export class SshRunner implements Runner {
  constructor(private keyFile: string, private stateDir: string) { mkdirSync(stateDir, { recursive: true, mode: 0o700 }); }
  knownHosts(hotkey: string) { return join(this.stateDir, hotkey + '.known_hosts'); }
  forget(hotkey: string) { rmSync(this.knownHosts(hotkey), { force: true }); }
  async run(t: Target, command: string, reply: (line: string) => string | undefined, timeoutMs: number) {
    const proc = Bun.spawn(['ssh', '-i', this.keyFile, '-p', String(t.port), '-T', '-F', '/dev/null',
      '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes',
      '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${this.knownHosts(t.hotkey)}`, '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-l', t.user, t.ip, command],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: {} });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    return await collect(proc, reply).finally(() => clearTimeout(timer));
  }
}

export async function collect(proc: { stdout: ReadableStream<Uint8Array>; stdin: any; exited: Promise<number> },
  reply: (line: string) => string | undefined) {
  const lines: string[] = [];
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of proc.stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > 4 << 20) break;
    let i: number;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      lines.push(line);
      const answer = reply(line);
      if (answer !== undefined) { proc.stdin.write(answer + '\n'); await proc.stdin.flush?.(); }
    }
  }
  try { proc.stdin.end(); } catch {}
  await proc.exited;
  return lines;
}

// ------------------------------------------------------------------------------------------------
// Scheduling and outcomes

export interface MinerView { hotkey: string; capacity: string; zdr: boolean; declaredDevices?: number;
  /** Admitted through TEE attestation. Informational: TEE miners are SSH-checked like everyone else. */
  tee?: boolean }
export interface HardwareHooks {
  /** Connected miners and a signature of their advertised capacity. */
  miners(): MinerView[];
  /** Pause new traffic to the miner and wait for it to go idle; resolves with whether it did. */
  hold(hotkey: string, waitMs: number): Promise<{ idle: boolean; release(): void }>;
  /** A gating check result for the epoch (subnet_checks kind 'hardware'). */
  record(hotkey: string, ok: boolean, detail: string): Promise<void>;
}

export class HardwareVerifier {
  private next = new Map<string, number>();
  private checked = new Map<string, string>();   // hotkey -> registration|capacity it was last checked with
  private running = new Set<string>();
  constructor(private o: {
    mode: HardwareMode; store: HardwareStore; runner: Runner; hooks: HardwareHooks; checker: { bytes: Buffer; sha256: string };
    currentEpoch: () => number; requiredFrom?: number;
    floors?: Floors; meanIntervalMs?: number; concurrency?: number; timeoutMs?: number; holdMs?: number;
    random?: () => number; now?: () => number; resolve?: (host: string) => Promise<string>; forget?: (hotkey: string) => void;
  }) {}
  private now() { return (this.o.now ?? Date.now)(); }
  private random() { return (this.o.random ?? Math.random)(); }
  private enforcing() {
    return this.o.mode === 'active' && this.o.requiredFrom !== undefined && this.o.currentEpoch() >= this.o.requiredFrom;
  }

  /** Random spacing, mean `meanIntervalMs`, never closer than a quarter of it. */
  private schedule(hotkey: string) {
    const mean = this.o.meanIntervalMs ?? 6 * 3600_000;
    this.next.set(hotkey, this.now() + Math.min(2 * mean, mean / 4 - Math.log(1 - this.random()) * mean * 0.75));
  }

  /** Called every 15 seconds: start due checks, and immediate ones on a new address or capacity. */
  async tick(): Promise<void> {
    if (this.o.mode === 'off') return;
    const hosts = new Map((await this.o.store.hosts()).map(h => [h.hotkey, h]));
    const work: Promise<void>[] = [];
    for (const m of this.o.hooks.miners()) {
      const h = hosts.get(m.hotkey);
      if (!h || this.running.has(m.hotkey) || this.running.size >= (this.o.concurrency ?? 16)) continue;
      const signature = `${h.host}|${h.port}|${h.login}|${h.gpus.join(',')}|${h.registered_at.valueOf()}|${m.capacity}|${m.zdr}`;
      const previous = this.checked.get(m.hotkey);
      const trigger = previous === undefined ? 'first' : previous !== signature ? 'changed' : (this.next.get(m.hotkey) ?? 0) <= this.now() ? 'random' : undefined;
      if (!trigger) continue;
      if (previous !== undefined && previous.split('|').slice(0, 5).join('|') !== signature.split('|').slice(0, 5).join('|')) this.o.forget?.(m.hotkey);
      this.checked.set(m.hotkey, signature);
      this.running.add(m.hotkey);
      work.push(this.check(m, h, trigger).then(() => {}, (e: any) => console.error('hardware_check_crashed', m.hotkey, e?.message)).finally(() => {
        this.running.delete(m.hotkey); this.schedule(m.hotkey);
      }));
    }
    await Promise.all(work);
  }

  /** Extra claims from TEE attestation. SSH is required on every tier and this never replaces it (it
   *  never counts toward the requirement). It adds NVIDIA-signed GPU UUIDs to the one-GPU-one-hotkey
   *  claims, so a GPU attested under one hotkey cannot be SSH-claimed by another, and gates the epoch
   *  when that rule is broken. Called on each attestation (connect, and re-attestation on expiry). */
  async attested(hotkey: string, uuids: readonly string[] = [], declaredDevices?: number): Promise<Verdict | undefined> {
    if (this.o.mode === 'off') return undefined;
    const valid = [...new Set(uuids.filter(u => typeof u === 'string' && GPU_UUID.test(u)))];
    const failures: string[] = [];
    if (!valid.length || valid.length !== uuids.length) failures.push('tee_gpu_uuids_missing');
    else if (declaredDevices !== undefined && valid.length < declaredDevices) failures.push('fewer_gpus_than_declared');
    else if ((await this.o.store.claim(hotkey, valid)).length) failures.push('gpu_claimed_by_another_hotkey');
    const verdict: Verdict = { ok: !failures.length, failures, warnings: [], zdrFailures: [],
      gpus: valid.map(uuid => ({ uuid, name: 'tee', class: null, memory_gib: 0, tflops: null, fill_gbps: null })) };
    await this.o.store.record(hotkey, this.o.mode, verdict, 'tee');
    console.info(JSON.stringify({ event: 'hardware_check', hotkey, mode: this.o.mode, trigger: 'tee', ok: verdict.ok, failures, gpus: valid.length }));
    // A pass here is not a hardware pass (that takes the SSH check); only a broken claim gates.
    if (this.enforcing() && !verdict.ok) await this.o.hooks.record(hotkey, false, 'hardware:tee:' + failures.join(','));
    return verdict;
  }

  async check(m: MinerView, h: Awaited<ReturnType<HardwareStore['hosts']>>[number], trigger: string): Promise<Verdict> {
    const nonce = randomBytes(32).toString('hex');
    const args = ['--nonce', nonce, ...(h.gpus.length ? ['--gpus', h.gpus.join(',')] : []),
      ...(m.zdr ? ['--zdr', '--ssh-port', String(h.port), ...(h.inference_port ? ['--inference-port', String(h.inference_port)] : [])] : [])];
    let samples: Sample[] = [], values: unknown[] = [], report: any, hash = '';
    let verdict: Verdict;
    const hold = await this.o.hooks.hold(m.hotkey, this.o.holdMs ?? 60_000);
    try {
      const ip = await (this.o.resolve ?? resolvePublic)(h.host);
      const lines = await this.o.runner.run({ ip, port: h.port, user: h.login, hotkey: m.hotkey }, remoteCommand(this.o.checker.bytes, args), line => {
        if (!hash) { hash = line.trim(); return undefined; }
        let msg: any; try { msg = JSON.parse(line); } catch { return undefined; }
        if (msg?.type === 'report' && !report) {
          report = msg;
          // A wrong hash means another program ran: ask for nothing and judge it failed below.
          if (hash !== this.o.checker.sha256) return JSON.stringify({ samples: [] });
          const proven = (Array.isArray(msg.proofs) ? msg.proofs : []).filter((p: any) => !p.error).map((p: any) => String(p.uuid));
          samples = pickSamples(proven, 8, () => this.random());
          return JSON.stringify({ samples: samples.map(s => [s.uuid, s.row, s.col]) });
        }
        if (msg?.type === 'samples') values = Array.isArray(msg.values) ? msg.values : [];
        return undefined;
      }, this.o.timeoutMs ?? 180_000);
      if (!lines.length) throw new Error('ssh_failed');
      verdict = hash !== this.o.checker.sha256 ? failed('checker_hash_mismatch')
        : evaluate(report, { nonce, zdr: m.zdr, idle: hold.idle, claimed: h.gpus, declaredDevices: m.declaredDevices, samples, values, floors: this.o.floors });
    } catch (e: any) {
      verdict = failed(e?.message === 'not_public' ? 'host_not_public' : 'ssh_failed');
    } finally { hold.release(); }
    if (verdict.ok || !verdict.failures.some(f => f.startsWith('ssh_') || f === 'host_not_public')) {
      const uuids = verdict.gpus.map(g => g.uuid);
      if (verdict.ok && uuids.length) {
        const held = await this.o.store.claim(m.hotkey, uuids, this.o.mode === 'active');
        if (held.length) verdict = { ...verdict, ok: false, failures: [...verdict.failures, 'gpu_claimed_by_another_hotkey'] };
      }
    }
    await this.o.store.record(m.hotkey, this.o.mode, verdict, trigger);
    console.info(JSON.stringify({ event: 'hardware_check', hotkey: m.hotkey, mode: this.o.mode, trigger, ok: verdict.ok,
      failures: verdict.failures, warnings: verdict.warnings, foreign_gpu_processes: verdict.foreignProcesses, gpus: verdict.gpus.map(g => g.class ?? g.name) }));
    if (this.o.mode === 'active' && (verdict.ok || this.enforcing())) {
      await this.o.hooks.record(m.hotkey, verdict.ok, verdict.ok ? 'hardware:pass' : 'hardware:' + verdict.failures.join(','));
      if (m.zdr && verdict.zdrFailures.length) await this.o.store.revokeZdr(m.hotkey);
    }
    return verdict;
  }
}

const failed = (code: string): Verdict => ({ ok: false, failures: [code], warnings: [], zdrFailures: [], gpus: [] });

// ------------------------------------------------------------------------------------------------
// Configuration and HTTP

export interface HardwareConfig {
  mode: HardwareMode;
  /** Private key file of Kitani's checker key (a separate secret: never the owner key or a coldkey). */
  keyFile: string;
  /** Its public half ("ssh-ed25519 AAAA..."), published for miners to authorise. */
  publicKey: string;
  /** Allowed source IPs/CIDRs for the checker key, normalized to CIDR notation. */
  checkerSources: string[];
  concurrency: number;
  /** Epoch from which a miner without a recent passing active check is gated. Needs mode=active. */
  requiredFrom?: number;
  stateDir: string;
  meanIntervalMs: number;
  floors: Floors;
}

/** Only literal IPs/CIDRs are allowed in OpenSSH's from= restriction, never patterns or options. */
export function parseCheckerSources(value: string): string[] {
  const sources = value.split(',').map(s => s.trim());
  if (!sources.length || sources.some(s => !s)) throw new Error('KITANI_HARDWARE_CHECKER_SOURCES needs a comma-separated list of IPs/CIDRs');
  return [...new Set(sources.map(source => {
    const parts = source.split('/'), ip = parts[0]!;
    const version = isIP(ip), maximum = version === 4 ? 32 : 128;
    if (!version || ip.includes('%') || parts.length > 2 ||
      (parts.length === 2 && (!/^(0|[1-9]\d*)$/.test(parts[1]!) || Number(parts[1]) > maximum)))
      throw new Error('KITANI_HARDWARE_CHECKER_SOURCES contains an invalid IP/CIDR');
    return `${ip.toLowerCase()}/${parts.length === 2 ? Number(parts[1]) : maximum}`;
  }))];
}

export function hardwareConfig(env: Record<string, string | undefined> = process.env): HardwareConfig | undefined {
  const mode = (env.KITANI_HARDWARE_MODE || 'off') as HardwareMode;
  if (!['off', 'shadow', 'active'].includes(mode)) throw new Error('KITANI_HARDWARE_MODE must be off, shadow or active');
  if (mode === 'off') {
    if (env.KITANI_HARDWARE_REQUIRED_FROM_EPOCH) throw new Error('KITANI_HARDWARE_REQUIRED_FROM_EPOCH needs KITANI_HARDWARE_MODE=active');
    return undefined;
  }
  const keyFile = env.KITANI_HARDWARE_SSH_KEY_FILE || '/run/secrets/kitani_hardware_ssh_key';
  const publicKey = (env.KITANI_HARDWARE_SSH_PUBLIC_KEY ?? '').trim();
  if (!/^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/=]+$/.test(publicKey.split(' ').slice(0, 2).join(' ')))
    throw new Error('KITANI_HARDWARE_SSH_PUBLIC_KEY must be an OpenSSH public key');
  const checkerSources = parseCheckerSources(env.KITANI_HARDWARE_CHECKER_SOURCES ?? '');
  const concurrency = Number(env.KITANI_HARDWARE_CONCURRENCY ?? 16);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 256)
    throw new Error('KITANI_HARDWARE_CONCURRENCY must be an integer between 1 and 256');
  const required = env.KITANI_HARDWARE_REQUIRED_FROM_EPOCH;
  if (required && !/^[1-9]\d{0,8}$/.test(required)) throw new Error('Invalid KITANI_HARDWARE_REQUIRED_FROM_EPOCH');
  if (required && mode !== 'active') throw new Error('KITANI_HARDWARE_REQUIRED_FROM_EPOCH needs KITANI_HARDWARE_MODE=active');
  const hours = Number(env.KITANI_HARDWARE_MEAN_HOURS ?? 6);
  if (!(hours >= 0.25 && hours <= 48)) throw new Error('KITANI_HARDWARE_MEAN_HOURS must be between 0.25 and 48');
  let floors: Floors = {};
  if (env.KITANI_HARDWARE_FLOORS) {
    floors = JSON.parse(env.KITANI_HARDWARE_FLOORS);
    if (!floors || typeof floors !== 'object' || Array.isArray(floors) || Object.values(floors).some(v => !(typeof v === 'number' && v >= 0)))
      throw new Error('KITANI_HARDWARE_FLOORS must be a JSON object of class name to TFLOP/s');
  }
  return { mode, keyFile, publicKey: publicKey.split(' ').slice(0, 2).join(' '), checkerSources, concurrency, requiredFrom: required ? Number(required) : undefined,
    stateDir: env.KITANI_HARDWARE_STATE_DIR || '/var/lib/kitani-hardware', meanIntervalMs: hours * 3600_000, floors };
}

/** The line a miner adds to ~/.ssh/authorized_keys of the checker login. */
export const authorizedKeysLine = (c: { publicKey: string; checkerSources: string[] }) =>
  `from="${c.checkerSources.join(',')}",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty,no-user-rc ${c.publicKey} kitani-hwcheck`;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

/** Public endpoints. Returns undefined for paths that are not ours. */
export async function hardwareRoutes(request: Request, url: URL, d: {
  config?: HardwareConfig; store?: HardwareStore; checker?: { sha256: string };
  connection?: (hotkey:string)=>string|undefined;
  onRegistered?: (hotkey:string)=>void;
  resolve?: (host: string) => Promise<string>; allow?: () => boolean;
}): Promise<Response | undefined> {
  if (!url.pathname.startsWith('/v1/subnet/hardware')) return undefined;
  if (!d.config || !d.store || !d.checker) return json({ error: { message: 'Hardware verification is off', type: 'not_found' } }, 404);
  if (url.pathname === '/v1/subnet/hardware/checker' && request.method === 'GET')
    return json({ mode: d.config.mode, sha256: d.checker.sha256, public_key: d.config.publicKey, checker_sources: d.config.checkerSources,
      authorized_keys: authorizedKeysLine(d.config), required_from_epoch: d.config.requiredFrom ?? null,
      source: 'https://github.com/kitani-inc/kitani-subnet/blob/main/gateway/hwcheck/kitani_hwcheck.py' });
  if (url.pathname === '/v1/subnet/hardware/register' && request.method === 'POST') {
    if (d.allow && !d.allow()) return json({ error: { message: 'Too many requests', type: 'rate_limited' } }, 429);
    let body: unknown;
    try { body = await request.json(); } catch { return json({ error: { message: 'invalid JSON', type: 'invalid_request_error' } }, 400); }
    let r: Registration;
    try {
      r = await verifyRegistration(body);
      await (d.resolve ?? resolvePublic)(r.host).catch(() => { throw new RegistrationError('host must resolve only to public addresses'); });
    } catch (e) {
      if (e instanceof RegistrationError) return json({ error: { message: e.message, type: 'invalid_request_error' } }, 422);
      throw e;
    }
    const stored = await d.store.register(r);
    if (!stored) return json({ error: { message: 'a newer registration is already stored', type: 'conflict' } }, 409);
    d.onRegistered?.(r.hotkey);
    return json({ registered: true, hotkey: r.hotkey, host: r.host, port: r.port, user: r.user, checker_sha256: d.checker.sha256 });
  }
  const m = /^\/v1\/subnet\/hardware\/([1-9A-HJ-NP-Za-km-z]{47,48})$/.exec(url.pathname);
  if (m && request.method === 'GET') {
    const latest = await d.store.latest(m[1]!);
    const connection = d.connection?.(m[1]!);
    if (!latest) return json({ hotkey: m[1], connection, checked: false });
    // GPU UUIDs are identifiers of the miner's hardware: keep them out of the public answer.
    const gpus = (Array.isArray(latest.gpus) ? latest.gpus : []).map(({ uuid: _uuid, ...g }: any) => g);
    return json({ hotkey: m[1], connection, checked: true, ...latest, gpus });
  }
  return json({ error: { message: 'Not found', type: 'not_found' } }, 404);
}
