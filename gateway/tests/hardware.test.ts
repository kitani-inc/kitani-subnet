import { afterAll, beforeEach, expect, test } from 'bun:test';
import { cryptoWaitReady, encodeAddress, sr25519PairFromSeed, sr25519Sign } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import {
  collect, MAX_CHECK_BYTES, authorizedKeysLine, parseCheckerSources, expectedEntry, evaluate, fillValue, hardwareConfig, hardwareRoutes, HardwareStore, HardwareVerifier,
  loadChecker, MATMUL_N, pickSamples, publicAddress, registrationMessage, remoteCommand, verifyRegistration,
  type MinerView, type Runner, type Target,
} from '../src/hardware';
import { checkReport, WorkerUnavailable } from '../src/hardware-worker';
import { Epochs } from '../src/scoring';
import { enableZdr, initializeTestDatabase, testDatabase } from './db';

const sql = testDatabase();
beforeEach(async () => { await initializeTestDatabase(sql); });
afterAll(() => sql.close());
await cryptoWaitReady();

const pair = (n: number) => sr25519PairFromSeed(new Uint8Array(32).fill(n));
const hotkeyOf = (n: number) => encodeAddress(pair(n).publicKey, 42);
const [A, B] = [hotkeyOf(1), hotkeyOf(2)];
const NONCE = '78563412' + '21436587' + 'ab'.repeat(28);
const UUID1 = 'GPU-0a1b2c3d-0000-1111-2222-333344445555', UUID2 = 'GPU-0a1b2c3d-0000-1111-2222-333344446666';
const GiB = 2 ** 30;

// ---------------------------------------------------------------------------------------------
// The checker's arithmetic, mirrored here

test('fill values match the Python checker reference vectors', () => {
  // Same vectors as gateway/tests/test_hwcheck.py.
  expect(Array.from({ length: 8 }, (_, i) => fillValue(0x12345678, i))).toEqual([2, -1, 1, 1, 1, -1, -1, 1]);
  for (let i = 0; i < 1000; i++) expect(Math.abs(fillValue(7, i))).toBeLessThanOrEqual(2);
});

test('an expected output entry is the exact integer dot product of the nonce-seeded inputs', () => {
  const n = 8, a = 0x12345678, b = 0x87654321;
  let sum = 0;
  for (let k = 0; k < n; k++) sum += fillValue(a, 3 * n + k) * fillValue(b, k * n + 5);
  expect(expectedEntry(NONCE, 3, 5, n)).toBe(sum);
  // Within float32's exact range even at full size: |entry| <= 4 * N.
  expect(Math.abs(expectedEntry(NONCE, 7, 9))).toBeLessThanOrEqual(4 * MATMUL_N);
});

// ---------------------------------------------------------------------------------------------
// Judging reports

function gpu(uuid: string, bus: string, o: Partial<{ name: string; total: number; used: number; mig: boolean; processes: { pid: number; used: number }[] }> = {}) {
  return { uuid, bus, name: o.name ?? 'NVIDIA H100 80GB HBM3', memory_total: o.total ?? 79.6 * GiB, memory_used: o.used ?? 70 * GiB,
    mig: o.mig ?? false, mig_pending: false, processes: o.processes ?? [{ pid: 100, used: 70 * GiB }] };
}
function report(nonce: string, gpus = [gpu(UUID1, '0000:01:00.0')], extra: Record<string, unknown> = {}) {
  return {
    type: 'report', nonce, nvml: gpus,
    procfs: gpus.map(g => ({ bus: g.bus, model: g.name, uuid: g.uuid })),
    cuda: gpus.map(g => ({ uuid: g.uuid, bus: g.bus })),
    proofs: gpus.map(g => ({ uuid: g.uuid, n: MATMUL_N, matmul_seconds: 0.02, fill_seconds: 0.005, filled: 8 * GiB })),
    gpu_processes: [{ pid: 100, name: 'python3', inference: true }],
    zdr: [],
    ...extra,
  };
}
function judge(r: any, o: Partial<Parameters<typeof evaluate>[1]> = {}) {
  const samples = o.samples ?? pickSamples((r.proofs ?? []).map((p: any) => p.uuid), 2);
  const values = o.values ?? samples.map(s => expectedEntry(NONCE, s.row, s.col));
  return evaluate(r, { nonce: NONCE, zdr: false, idle: true, claimed: [], ...o, samples, values });
}

test('a matching, idle, unshared GPU that multiplies correctly at class speed passes', () => {
  const v = judge(report(NONCE));
  expect(v).toMatchObject({ ok: true, failures: [], warnings: [] });
  expect(v.gpus[0]).toMatchObject({ uuid: UUID1, class: 'h100', memory_gib: 79.6 });
  expect(v.gpus[0]!.tflops).toBeGreaterThan(6);
});

test('both RTX PRO 5000 Blackwell editions get a known class; a wrong memory size is still refused', () => {
  for (const [name, gib] of [['NVIDIA RTX PRO 5000 Blackwell', 47.8], ['NVIDIA RTX PRO 5000 72GB Blackwell', 71.6]] as const) {
    const v = judge(report(NONCE, [gpu(UUID1, '0000:01:00.0', { name, total: gib * GiB, used: 40 * GiB, processes: [{ pid: 100, used: 40 * GiB }] })]));
    expect(v).toMatchObject({ ok: true, failures: [], warnings: [] });       // no unknown_class
    expect(v.gpus[0]!.class).toBe('rtxpro5000');
  }
  const wrong = judge(report(NONCE, [gpu(UUID1, '0000:01:00.0', { name: 'NVIDIA RTX PRO 5000 Blackwell', total: 32 * GiB, used: 20 * GiB, processes: [{ pid: 100, used: 20 * GiB }] })]));
  expect(wrong.failures).toContain('memory_mismatch');
});

test('each faked or shared GPU is refused with its reason', () => {
  const cases: [any, Partial<Parameters<typeof evaluate>[1]>, string][] = [
    [report('00'.repeat(32)), {}, 'bad_report'],
    [report(NONCE, [gpu(UUID1, '0000:01:00.0', { mig: true })]), {}, 'mig_enabled'],
    [report(NONCE, [gpu(UUID1, '0000:01:00.0', { total: 24 * GiB })]), {}, 'memory_mismatch'],
    [report(NONCE, [gpu(UUID1, '0000:01:00.0', { processes: [{ pid: 100, used: 35 * GiB }, { pid: 101, used: 35 * GiB }] })],
      { gpu_processes: [{ pid: 100, inference: true }, { pid: 101, inference: true }] }), {}, 'gpu_shared'],
    [report(NONCE, [gpu(UUID1, '0000:01:00.0')], { proofs: [{ uuid: UUID1, n: MATMUL_N, matmul_seconds: 5, fill_seconds: 1, filled: GiB }] }), {}, 'below_class'],
    [report(NONCE, [gpu(UUID1, '0000:01:00.0')], { procfs: [{ bus: '0000:01:00.0', model: 'NVIDIA H100 80GB HBM3', uuid: UUID2 }] }), {}, 'procfs_nvml_mismatch'],
    [report(NONCE, [gpu(UUID1, '0000:01:00.0')], { cuda: [] }), {}, 'cuda_unavailable'],
    [report(NONCE, [gpu(UUID1, '0000:01:00.0')], { proofs: [{ uuid: UUID1, error: 'insufficient_free_vram' }] }), {}, 'proof_failed:insufficient_free_vram'],
    [report(NONCE), { claimed: [UUID2] }, 'claimed_gpu_missing'],
    [report(NONCE), { declaredDevices: 2 }, 'fewer_gpus_than_declared'],
  ];
  for (const [r, o, code] of cases) {
    const v = judge(r, o);
    expect(v.ok).toBe(false);
    expect(v.failures).toContain(code);
  }
});

test('a wrong sampled output entry fails the multiply', () => {
  const samples = pickSamples([UUID1], 4);
  const values = samples.map(s => expectedEntry(NONCE, s.row, s.col));
  values[2] = (values[2] as number) + 1;
  expect(judge(report(NONCE), { samples, values }).failures).toContain('matmul_wrong');
  expect(judge(report(NONCE), { samples, values: [] }).failures).toContain('matmul_wrong');
});

test('timing on a busy GPU is a warning, not a failure; floors come from configuration', () => {
  const slow = report(NONCE, [gpu(UUID1, '0000:01:00.0')], { proofs: [{ uuid: UUID1, n: MATMUL_N, matmul_seconds: 5, fill_seconds: 1, filled: GiB }] });
  expect(judge(slow, { idle: false })).toMatchObject({ ok: true, warnings: ['busy_timing'] });
  expect(judge(report(NONCE), { floors: { h100: 100 } }).failures).toContain('below_class');
});

test('ZDR findings fail only a ZDR miner; foreign GPU work and unaccounted VRAM are ZDR failures', () => {
  const r = report(NONCE, [gpu(UUID1, '0000:01:00.0', { used: 79 * GiB, processes: [{ pid: 100, used: 60 * GiB }, { pid: 300, used: 1 * GiB }] })],
    { gpu_processes: [{ pid: 100, inference: true }, { pid: 300, inference: false }],
      zdr: [{ code: 'packet_capture', severity: 'fail' }, { code: 'inference_env_unreadable', severity: 'info' }] });
  const open = judge(r);
  expect(open.ok).toBe(true);
  expect(open.warnings.sort()).toEqual(['foreign_gpu_process', 'unaccounted_vram']);
  const zdr = judge(r, { zdr: true });
  expect(zdr.ok).toBe(false);
  expect(zdr.zdrFailures.sort()).toEqual(['foreign_gpu_process', 'packet_capture', 'unaccounted_vram']);
  expect(zdr.failures).toContain('zdr:packet_capture');
  expect(judge(report(NONCE, undefined, { zdr: undefined }), { zdr: true }).zdrFailures).toEqual(['zdr_scan_missing']);
});

// ---------------------------------------------------------------------------------------------
// Registration

async function signed(n: number, fields: Partial<Record<string, unknown>> = {}) {
  const body: any = { hotkey: hotkeyOf(n), host: '203.0.113.7', port: 2222, user: 'kitani', inference_port: 8000, gpus: [UUID1],
    issued_at: Date.now(), ...fields };
  body.signature = u8aToHex(sr25519Sign(registrationMessage(body), pair(n)));
  return body;
}

test('a registration signed by the hotkey verifies; any edited field, a stale time or root is refused', async () => {
  const body = await signed(1);
  expect(await verifyRegistration(body)).toMatchObject({ hotkey: A, host: '203.0.113.7', port: 2222, user: 'kitani', gpus: [UUID1] });
  await expect(verifyRegistration({ ...body, port: 2223 })).rejects.toThrow('bad signature');
  await expect(verifyRegistration({ ...body, hotkey: B })).rejects.toThrow('bad signature');
  await expect(verifyRegistration(await signed(1, { issued_at: Date.now() - 11 * 60_000 }))).rejects.toThrow('issued_at');
  await expect(verifyRegistration(await signed(1, { user: 'root' }))).rejects.toThrow('non-root');
  await expect(verifyRegistration(await signed(1, { host: '10.0.0.5' }))).rejects.toThrow('public');
  await expect(verifyRegistration(await signed(1, { gpus: ['GPU-x'] }))).rejects.toThrow('GPU UUIDs');
});

test('the signed message matches the miner CLI byte for byte', () => {
  // Same literal as miner/tests/test_hardware.py.
  expect(registrationMessage({ hotkey: '5Hk', host: '203.0.113.7', port: 2222, user: 'kitani', inference_port: 8000, gpus: [UUID1], issued_at: 1765000000000 }))
    .toBe(`kitani-subnet/v1/hardware|5Hk|203.0.113.7|2222|kitani|8000|${UUID1}|1765000000000`);
  expect(registrationMessage({ hotkey: '5Hk', host: 'h', port: 22, user: 'u', inference_port: null, gpus: [], issued_at: 1 })).toBe('kitani-subnet/v1/hardware|5Hk|h|22|u|||1');
});

test('only public unicast addresses are reachable', () => {
  for (const ip of ['8.8.8.8', '203.0.113.7', '2606:4700::1111']) expect(publicAddress(ip)).toBe(true);
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'example'])
    expect(publicAddress(ip)).toBe(false);
});

// ---------------------------------------------------------------------------------------------
// The exact remote command

test('the remote command uploads, hashes, runs with an empty environment and deletes the checker', async () => {
  const checker = await loadChecker();
  const cmd = remoteCommand(checker.bytes, ['--nonce', NONCE, '--zdr']);
  expect(cmd).toContain("trap 'rm -rf \"$d\"' EXIT");
  expect(cmd).toContain('sha256sum "$d/k.py" | cut -c1-64');
  expect(cmd).toContain(`env -i PATH=/usr/local/bin:/usr/bin:/bin python3 -I "$d/k.py" --nonce ${NONCE} --zdr`);
  expect(cmd).toContain(checker.bytes.toString('base64'));
  expect(() => remoteCommand(checker.bytes, ["x'; rm -rf ~"])).toThrow('unsafe');
});

test('the remote command runs under a POSIX shell and reports the uploaded file hash', async () => {
  if (!Bun.which('sha256sum') || !Bun.which('base64') || !Bun.which('python3')) return;
  const script = Buffer.from('import sys\nprint("ran", sys.argv[1:])\n');
  const proc = Bun.spawn(['sh', '-c', remoteCommand(script, ['--nonce', 'ab'])], { stdout: 'pipe' });
  const out = (await new Response(proc.stdout).text()).trim().split('\n');
  expect(await proc.exited).toBe(0);
  expect(out[0]).toBe(new Bun.CryptoHasher('sha256').update(script).digest('hex'));
  expect(out[1]).toBe("ran ['--nonce', 'ab']");
});

// ---------------------------------------------------------------------------------------------
// Store

test('a GPU UUID belongs to one hotkey subnet-wide; a second claim is refused until the first lapses', async () => {
  const store = new HardwareStore(sql);
  expect(await store.claim(A, [UUID1])).toEqual([]);
  expect(await store.claim(A, [UUID1])).toEqual([]);
  expect(await store.claim(B, [UUID2, UUID1])).toEqual([UUID1]);
  expect((await sql`SELECT uuid FROM subnet_gpu_claims WHERE hotkey=${B}`).length).toBe(0);
  await sql`UPDATE subnet_gpu_claims SET last_seen=now()-interval '8 days'`;
  expect(await store.claim(B, [UUID1])).toEqual([]);
  expect((await sql`SELECT hotkey FROM subnet_gpu_claims WHERE uuid=${UUID1}`)[0].hotkey).toBe(B);
});

test('a registration replaces an older one but never a newer one', async () => {
  const store = new HardwareStore(sql);
  const newer = await verifyRegistration(await signed(1, { port: 22 }));
  const older = await verifyRegistration(await signed(1, { port: 23, issued_at: newer.issued_at - 1000 }));
  expect(await store.register(newer)).toBe(true);
  expect(await store.register(older)).toBe(false);
  expect((await store.hosts())[0]).toMatchObject({ hotkey: A, port: 22, gpus: [UUID1], inference_port: 8000 });
});

// ---------------------------------------------------------------------------------------------
// Verifier with a simulated box

class FakeBox implements Runner {
  sampleCounts: number[] = [];
  calls: { target: Target; command: string }[] = [];
  constructor(public build: (nonce: string) => any = n => report(n), public hash?: string, public wrong = false) {}
  async run(target: Target, command: string, reply: Parameters<Runner["run"]>[2]) {
    this.calls.push({ target, command });
    const nonce = /--nonce ([0-9a-f]{64})/.exec(command)![1]!;
    const lines = [this.hash ?? new Bun.CryptoHasher('sha256').update(Buffer.from(/'([A-Za-z0-9+/=]+)' \| base64 -d/.exec(command)![1]!, 'base64')).digest('hex')];
    await reply(lines[0]!);
    const r = JSON.stringify(this.build(nonce));
    lines.push(r);
    const asked = JSON.parse(await reply(r) ?? '{"samples":[]}').samples as [string, number, number][];
    this.sampleCounts.push(asked.length);
    const values = asked.map(([, row, col]) => expectedEntry(nonce, row, col) + (this.wrong ? 1 : 0));
    const answer = JSON.stringify({ type: 'samples', values });
    lines.push(answer); await reply(answer);
    return lines;
  }
}

async function setup(o: { mode?: 'shadow' | 'active'; box?: FakeBox; miners?: MinerView[]; now?: () => number; currentEpoch?: () => number; requiredFrom?: number } = {}) {
  const store = new HardwareStore(sql);
  await store.register(await verifyRegistration(await signed(1)));
  const box = o.box ?? new FakeBox();
  const recorded: [string, boolean, string][] = [], holds: string[] = [];
  let miners = o.miners ?? [{ hotkey: A, capacity: 'm=4', zdr: false }];
  const verifier = new HardwareVerifier({
    mode: o.mode ?? 'active', currentEpoch: o.currentEpoch ?? (() => 100), requiredFrom: o.requiredFrom ?? 100, store, runner: box, checker: await loadChecker(), resolve: async h => h, now: o.now, random: () => 0.5,
    hooks: { miners: () => miners, hold: async h => { holds.push(h); return { idle: true, release() {} }; },
      record: async (h, ok, d) => { recorded.push([h, ok, d]); } },
  });
  return { store, box, recorded, holds, verifier, setMiners: (m: MinerView[]) => { miners = m; } };
}

test('an active check of an honest box passes, claims its GPU and records a passing gate', async () => {
  const { store, box, recorded, holds, verifier } = await setup();
  await verifier.tick();
  expect(box.calls).toHaveLength(1);
  expect(box.calls[0]!.target).toEqual({ ip: '203.0.113.7', port: 2222, user: 'kitani', hotkey: A });
  expect(box.calls[0]!.command).toContain(`--gpus ${UUID1}`);
  expect(holds).toEqual([A]);
  expect(recorded).toEqual([[A, true, 'hardware:pass']]);
  expect(await store.latest(A)).toMatchObject({ mode: 'active', ok: true, failures: [] });
  expect((await sql`SELECT hotkey FROM subnet_gpu_claims WHERE uuid=${UUID1}`)[0].hotkey).toBe(A);
  expect((await store.passed(new Date(Date.now() - 60_000), new Date(Date.now() + 60_000))).has(A)).toBe(true);
});

test('a GPU already claimed by another hotkey (any coldkey) fails the check', async () => {
  const { store, recorded, verifier } = await setup();
  await store.claim(B, [UUID1]);
  await verifier.tick();
  expect(recorded[0]![1]).toBe(false);
  expect(recorded[0]![2]).toContain('gpu_claimed_by_another_hotkey');
});

test('a changed checker hash or wrong multiply fails; shadow mode records but never gates', async () => {
  const hashed = await setup({ box: new FakeBox(undefined, 'f'.repeat(64)) });
  await hashed.verifier.tick();
  expect(hashed.recorded).toEqual([[A, false, 'hardware:checker_hash_mismatch']]);

  await initializeTestDatabase(sql);
  const wrong = await setup({ box: new FakeBox(undefined, undefined, true) });
  await wrong.verifier.tick();
  expect(wrong.recorded[0]![2]).toContain('matmul_wrong');

  await initializeTestDatabase(sql);
  const shadow = await setup({ mode: 'shadow', box: new FakeBox(undefined, undefined, true) });
  await shadow.verifier.tick();
  expect(shadow.recorded).toEqual([]);
  expect(await shadow.store.latest(A)).toMatchObject({ mode: 'shadow', ok: false });
  expect((await shadow.store.passed(new Date(0), new Date(Date.now() + 60_000))).size).toBe(0);
});

test('a ZDR miner failing the integrity scan is gated and loses ZDR routing', async () => {
  await enableZdr(sql, A, hotkeyOf(9));
  const box = new FakeBox(n => report(n, undefined, { zdr: [{ code: 'tracer_process', severity: 'fail' }] }));
  const { recorded, verifier } = await setup({ box, miners: [{ hotkey: A, capacity: 'm=4', zdr: true }] });
  await verifier.tick();
  expect(box.calls[0]!.command).toContain('--zdr --ssh-port 2222 --inference-port 8000');
  expect(recorded[0]).toEqual([A, false, 'hardware:zdr:tracer_process']);
  expect((await sql`SELECT enabled,operator_blocked FROM subnet_zdr_providers WHERE hotkey=${A}`)[0]).toEqual({ enabled: false, operator_blocked: true });
});

test('an unreachable box fails without claiming anything', async () => {
  const box: Runner = { run: async () => { throw new Error('connection refused'); } };
  const { recorded, verifier } = await setup({ box: box as FakeBox });
  await verifier.tick();
  expect(recorded).toEqual([[A, false, 'hardware:ssh_failed']]);
  expect((await sql`SELECT 1 FROM subnet_gpu_claims`).length).toBe(0);
});

test('checks repeat at random times and at once when capacity or the address changes', async () => {
  let clock = Date.now();
  const { box, verifier, setMiners, store } = await setup({ now: () => clock });
  await verifier.tick();
  await verifier.tick();
  expect(box.calls).toHaveLength(1);                       // not due yet
  setMiners([{ hotkey: A, capacity: 'm=8', zdr: false }]);
  await verifier.tick();
  expect(box.calls).toHaveLength(2);                       // capacity changed
  clock += 12 * 3600_000;                                   // past the longest random gap (2 x 6h)
  await verifier.tick();
  expect(box.calls).toHaveLength(3);
  await store.register(await verifyRegistration(await signed(1, { host: '198.51.100.9', issued_at: Date.now() + 1000 })));
  await verifier.tick();
  expect(box.calls).toHaveLength(4);
  expect(box.calls[3]!.target.ip).toBe('198.51.100.9');
  expect((await sql`SELECT trigger FROM subnet_hardware_results ORDER BY id`).map((r: any) => r.trigger))
    .toEqual(['first', 'changed', 'random', 'changed']);
});

test('a hotkey without a registration is not checked', async () => {
  const { box, verifier } = await setup({ miners: [{ hotkey: B, capacity: 'm=4', zdr: false }] });
  await verifier.tick();
  expect(box.calls).toHaveLength(0);
});

// ---------------------------------------------------------------------------------------------
// Scoring: once required, a miner without a recent passing check is gated

test('from the required epoch, a miner without a passing active check is gated to zero', async () => {
  let now = Date.UTC(2026, 11, 2);
  const e = new Epochs(sql, '55'.repeat(32), 132, 360, 'OWNER', () => now), epoch = e.current();
  for (const h of [A, B]) for (let i = 0; i < 13; i++) await e.recordCheck(h, 'liveness', true, 'm');
  const asked: [Date, Date][] = [];
  e.hardwareRequired = { from: epoch, passed: async (from, to) => { asked.push([from, to]); return new Set([A]); } };
  now += 360 * 12 * 1000;
  const result = JSON.parse((await e.close(epoch)).payload);
  expect(result.stats[A].gated).toBeFalsy();
  expect(result.stats[B].gated).toBe(true);
  expect(result.weights[B] ?? 0).toBe(0);
  const epochMs = 360 * 12 * 1000;
  expect(asked).toEqual([[new Date(epoch * epochMs - 24 * 3600_000), new Date((epoch + 1) * epochMs)]]);
});

test('before the required epoch nothing changes', async () => {
  let now = Date.UTC(2026, 11, 2);
  const e = new Epochs(sql, '55'.repeat(32), 132, 360, 'OWNER', () => now), epoch = e.current();
  for (let i = 0; i < 13; i++) await e.recordCheck(B, 'liveness', true, 'm');
  e.hardwareRequired = { from: epoch + 1, passed: async () => new Set() };
  now += 360 * 12 * 1000;
  expect(JSON.parse((await e.close(epoch)).payload).stats[B].gated).toBeFalsy();
});

// ---------------------------------------------------------------------------------------------
// Configuration and endpoints

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExample';
test('configuration: off by default, required gating only in active mode', () => {
  expect(hardwareConfig({})).toBeUndefined();
  const base = { KITANI_HARDWARE_MODE: 'shadow', KITANI_HARDWARE_SSH_PUBLIC_KEY: KEY + ' comment', KITANI_HARDWARE_CHECKER_SOURCES: '198.51.100.1' };
  expect(hardwareConfig(base)).toMatchObject({ mode: 'shadow', publicKey: KEY, checkerSources: ['198.51.100.1/32'], meanIntervalMs: 6 * 3600_000, floors: {} });
  expect(() => hardwareConfig({ ...base, KITANI_HARDWARE_REQUIRED_FROM_EPOCH: '100' })).toThrow('needs KITANI_HARDWARE_MODE=active');
  expect(() => hardwareConfig({ KITANI_HARDWARE_REQUIRED_FROM_EPOCH: '100' })).toThrow('needs KITANI_HARDWARE_MODE=active');
  expect(hardwareConfig({ ...base, KITANI_HARDWARE_MODE: 'active', KITANI_HARDWARE_REQUIRED_FROM_EPOCH: '100', KITANI_HARDWARE_FLOORS: '{"h100":20}' }))
    .toMatchObject({ requiredFrom: 100, floors: { h100: 20 } });
  expect(() => hardwareConfig({ ...base, KITANI_HARDWARE_CHECKER_SOURCES: 'gateway.kitani.ai' })).toThrow('CHECKER_SOURCES');
  expect(() => hardwareConfig({ ...base, KITANI_HARDWARE_SSH_PUBLIC_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----' })).toThrow('public key');
  expect(authorizedKeysLine({ publicKey: KEY, checkerSources: ['198.51.100.1/32'] }))
    .toBe(`from="198.51.100.1/32",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty,no-user-rc ${KEY} kitani-hwcheck`);
});

test('endpoints: checker details, signed registration and the public result without GPU UUIDs', async () => {
  const config = hardwareConfig({ KITANI_HARDWARE_MODE: 'active', KITANI_HARDWARE_SSH_PUBLIC_KEY: KEY, KITANI_HARDWARE_CHECKER_SOURCES: '198.51.100.1' })!;
  const store = new HardwareStore(sql), checker = await loadChecker();
  const d = { config, store, checker, resolve: async (h: string) => h };
  const call = (path: string, init?: RequestInit) => hardwareRoutes(new Request('http://x' + path, init), new URL('http://x' + path), d);

  const info = await (await call('/v1/subnet/hardware/checker'))!.json();
  expect(info).toMatchObject({ mode: 'active', sha256: checker.sha256, checker_sources: ['198.51.100.1/32'], public_key: KEY });

  const ok = await call('/v1/subnet/hardware/register', { method: 'POST', body: JSON.stringify(await signed(1)) });
  expect(ok!.status).toBe(200);
  const bad = await call('/v1/subnet/hardware/register', { method: 'POST', body: JSON.stringify({ ...(await signed(1)), port: 1 }) });
  expect(bad!.status).toBe(422);
  const privateDns = await hardwareRoutes(new Request('http://x/v1/subnet/hardware/register', { method: 'POST', body: JSON.stringify(await signed(2, { host: 'box.example.com' })) }),
    new URL('http://x/v1/subnet/hardware/register'), { ...d, resolve: async () => { throw new Error('not_public'); } });
  expect(privateDns!.status).toBe(422);

  expect(await (await call(`/v1/subnet/hardware/${B}`))!.json()).toEqual({ hotkey: B, checked: false });
  await store.record(A, 'active', { ok: true, failures: [], warnings: [], zdrFailures: [], gpus: [{ uuid: UUID1, name: 'H100', class: 'h100', memory_gib: 79.6, tflops: 7, fill_gbps: 1000 }] }, 'first');
  const latest = await (await call(`/v1/subnet/hardware/${A}`))!.json();
  expect(latest).toMatchObject({ hotkey: A, checked: true, ok: true, gpus: [{ name: 'H100', class: 'h100' }] });
  expect(JSON.stringify(latest)).not.toContain(UUID1);

  expect((await hardwareRoutes(new Request('http://x/v1/subnet/hardware/checker'), new URL('http://x/v1/subnet/hardware/checker'), {}))!.status).toBe(404);
  expect(await hardwareRoutes(new Request('http://x/health'), new URL('http://x/health'), d)).toBeUndefined();
});

test('TEE attestation claims its GPUs but never satisfies the SSH requirement; a broken claim gates', async () => {
  const { recorded, verifier, store } = await setup();
  expect(await verifier.attested(B, [UUID1, UUID2], 2)).toMatchObject({ ok: true });
  expect(recorded).toEqual([]);                                         // an attestation alone is not a hardware pass
  expect((await sql`SELECT uuid FROM subnet_gpu_claims WHERE hotkey=${B} ORDER BY uuid`).map((r: any) => r.uuid)).toEqual([UUID1, UUID2]);
  expect((await store.passed(new Date(Date.now() - 60_000), new Date(Date.now() + 60_000))).has(B)).toBe(false);
  // The SSH-checked hotkey A now finds its GPU taken by the TEE hotkey.
  await verifier.tick();
  expect(recorded[0]).toEqual([A, false, 'hardware:gpu_claimed_by_another_hotkey']);
  expect((await verifier.attested(B, [], 1))!.failures).toEqual(['tee_gpu_uuids_missing']);
  expect(recorded[1]).toEqual([B, false, 'hardware:tee:tee_gpu_uuids_missing']);
  expect((await verifier.attested(B, [UUID1, 'GPU-bad'], 1))!.failures).toEqual(['tee_gpu_uuids_missing']);
  expect((await verifier.attested(B, [UUID1], 2))!.failures).toEqual(['fewer_gpus_than_declared']);

  await initializeTestDatabase(sql);
  const shadow = await setup({ mode: 'shadow' });
  await shadow.verifier.attested(B, []);
  expect(shadow.recorded).toEqual([]);
  expect(await shadow.store.latest(B)).toMatchObject({ mode: 'shadow', ok: false });
});

test('TEE miners are SSH-checked like every other miner, and an SSH pass is what counts', async () => {
  const { box, verifier, store, recorded } = await setup({ miners: [{ hotkey: A, capacity: 'm=4', zdr: false, tee: true }] });
  await verifier.tick();
  expect(box.calls).toHaveLength(1);
  expect(recorded).toEqual([[A, true, 'hardware:pass']]);
  expect((await store.passed(new Date(Date.now() - 60_000), new Date(Date.now() + 60_000))).has(A)).toBe(true);
});

test('checker sources accept literal IPs and CIDRs and reject SSH-option injection', () => {
  expect(parseCheckerSources('64.177.53.185, 23.165.236.0/24,2602:f2bb::/40,2606:4700::1111'))
    .toEqual(['64.177.53.185/32', '23.165.236.0/24', '2602:f2bb::/40', '2606:4700::1111/128']);
  for (const value of ['', 'hostname', '1.2.3.4,', '1.2.3.4/33', '::1/129', '1.2.3.4/-1', '1.2.3.4/01', '1.2.3.4/2/3', '*', '1.2.3.4",command="evil', 'fe80::1%en0'])
    expect(() => parseCheckerSources(value)).toThrow('CHECKER_SOURCES');
  expect(authorizedKeysLine({ publicKey: KEY, checkerSources: ['1.2.3.4/32', '2602:f2bb::/40'] }))
    .toStartWith('from="1.2.3.4/32,2602:f2bb::/40",');
  const base = { KITANI_HARDWARE_MODE: 'shadow', KITANI_HARDWARE_SSH_PUBLIC_KEY: KEY, KITANI_HARDWARE_CHECKER_SOURCES: '1.2.3.4' };
  expect(hardwareConfig(base)?.concurrency).toBe(16);
  expect(hardwareConfig({ ...base, KITANI_HARDWARE_CONCURRENCY: '7' })?.concurrency).toBe(7);
  for (const value of ['0', '-1', '1.2', '257', 'NaN']) expect(() => hardwareConfig({ ...base, KITANI_HARDWARE_CONCURRENCY: value })).toThrow('CONCURRENCY');
});

test('expanded IPv6 and mapped hexadecimal loopback/private addresses cannot bypass public-address filtering', () => {
  for (const value of ['0:0:0:0:0:0:0:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:a00:1', '::ffff:ac13:1', '::ffff:c0a8:101', '2001:0db8:0:0::1', 'fe80:0:0:0::1', '::ffff:169.254.169.254'])
    expect(publicAddress(value)).toBe(false);
  expect(publicAddress('::ffff:808:808')).toBe(true);
});

test('active grace records failures without gating or revoking ZDR, then enforces at the exact epoch', async () => {
  let epoch = 99;
  await enableZdr(sql, A, hotkeyOf(9));
  const box = new FakeBox(n => report(n, undefined, { zdr: [{ code: 'tracer_process', severity: 'fail' }] }));
  const { verifier, recorded, store, setMiners } = await setup({ box, currentEpoch: () => epoch, requiredFrom: 100, miners: [{ hotkey: A, capacity: 'm=4', zdr: true }] });
  await verifier.tick();
  expect(recorded).toEqual([]);
  expect(await store.latest(A)).toMatchObject({ mode: 'active', ok: false, failures: ['zdr:tracer_process'] });
  expect((await sql`SELECT enabled,operator_blocked FROM subnet_zdr_providers WHERE hotkey=${A}`)[0]).toEqual({ enabled: true, operator_blocked: false });
  await verifier.attested(B, []);
  expect(recorded).toEqual([]);
  epoch = 100;
  setMiners([{ hotkey: A, capacity: 'm=5', zdr: true }]);
  await verifier.tick();
  expect(recorded[0]).toEqual([A, false, 'hardware:zdr:tracer_process']);
  expect((await sql`SELECT enabled,operator_blocked FROM subnet_zdr_providers WHERE hotkey=${A}`)[0]).toEqual({ enabled: false, operator_blocked: true });
  await verifier.attested(B, []);
  expect(recorded[1]).toEqual([B, false, 'hardware:tee:tee_gpu_uuids_missing']);
});

test('a passing SSH check during grace counts, and same-address re-registration triggers a changed check immediately', async () => {
  const { verifier, recorded, store, box } = await setup({ currentEpoch: () => 99, requiredFrom: 100 });
  await verifier.tick();
  expect(recorded).toEqual([[A, true, 'hardware:pass']]);
  expect((await store.passed(new Date(Date.now() - 60_000), new Date(Date.now() + 60_000))).has(A)).toBe(true);
  await store.register(await verifyRegistration(await signed(1, { issued_at: Date.now() + 1000 })));
  await verifier.tick();
  expect(box.calls).toHaveLength(2);
  expect((await sql`SELECT trigger FROM subnet_hardware_results ORDER BY id`).map((r: any) => r.trigger)).toEqual(['first', 'changed']);
});

test('proxy/listener findings stay visible as warnings even from old checker reports', () => {
  for (const severity of [undefined, 'fail', 'warning', 'info']) {
    const v = judge(report(NONCE, undefined, { zdr: [
      { code: 'proxy_process', severity, tool: 'cloudflared' }, { code: 'extra_listener', severity, port: 8080 },
    ] }), { zdr: true });
    expect(v).toMatchObject({ ok: true, failures: [], zdrFailures: [] });
    expect(v.warnings.sort()).toEqual(['extra_listener', 'proxy_process']);
  }
});

test('report severity cannot downgrade capture, logging, tracing, hidden processes or foreign GPU work', () => {
  const codes = ['packet_capture', 'tracer_process', 'inference_traced', 'ebpf_tracing', 'request_logging_flag',
    'request_logging_env', 'proc_hidepid', 'foreign_gpu_process'];
  for (const severity of ['info', 'warning']) {
    const v = judge(report(NONCE, undefined, { zdr: [
      { code: 'proxy_process', severity }, ...codes.map(code => ({ code, severity })),
    ] }), { zdr: true });
    expect(v.ok).toBe(false);
    expect(v.zdrFailures.sort()).toEqual([...codes].sort());
    expect(v.warnings).toContain('proxy_process');
  }
  expect(judge(report(NONCE, undefined, { zdr: [{ code: 'proxy_process!', severity: 'info' }] }), { zdr: true }).zdrFailures)
    .toEqual(['invalid_zdr_finding']);
});

test('a warning-only hardware pass never grants or restores ZDR approval', async () => {
  await sql`INSERT INTO subnet_zdr_providers(hotkey,enabled,operator_blocked) VALUES (${A},false,true)`;
  const box = new FakeBox(n => report(n, undefined, { zdr: [
    { code: 'proxy_process', tool: 'cloudflared' }, { code: 'extra_listener', port: 8080 },
  ] }));
  const { verifier, recorded, store } = await setup({ box, miners: [{ hotkey: A, capacity: 'm=4', zdr: true }] });
  await verifier.tick();
  expect(recorded).toEqual([[A, true, 'hardware:pass']]);
  expect(await store.latest(A)).toMatchObject({ ok: true, failures: [], warnings: ['proxy_process', 'extra_listener'] });
  expect((await sql`SELECT enabled,operator_blocked FROM subnet_zdr_providers WHERE hotkey=${A}`)[0])
    .toEqual({ enabled: false, operator_blocked: true });
});

test('one claimed GPU passes when procfs also exposes unclaimed host GPUs', () => {
  const r = report(NONCE);
  r.procfs.push({ uuid: UUID2, bus: '0000:02:00.0', model: 'NVIDIA GeForce RTX 5090' });
  expect(judge(r, { claimed: [UUID1], declaredDevices: 1 })).toMatchObject({ ok: true, failures: [] });
  expect(judge(r).ok).toBe(true); // An omitted GPU list means all NVML-visible GPUs, not all host procfs devices.
  expect(judge(r, { claimed: [UUID1], declaredDevices: 2 }).failures).toContain('fewer_gpus_than_declared');
});

test('unclaimed host devices do not need matching CUDA/procfs entries or successful proofs', () => {
  const r = report(NONCE);
  r.nvml.push(gpu(UUID2, '0000:02:00.0', { mig: true }));
  r.proofs.push({ uuid: UUID2, error: 'insufficient_free_vram' } as any);
  expect(judge(r, { claimed: [UUID1] })).toMatchObject({ ok: true, failures: [] });
  const all = judge(r);
  expect(all.ok).toBe(false);
  expect(all.failures).toContain('procfs_nvml_mismatch');
  expect(all.failures).toContain('cuda_nvml_mismatch');
  expect(all.failures).toContain('proof_failed:insufficient_free_vram');
});

test('missing or contradictory claimed CUDA/procfs identity fails even if other host GPUs exist', () => {
  const other = { uuid: UUID2, bus: '0000:02:00.0', model: 'NVIDIA H100 80GB HBM3' };
  for (const view of ['procfs', 'cuda'] as const) {
    for (const replacement of [other, { ...other, uuid: UUID1 }, { ...other, bus: '0000:01:00.0' }]) {
      const r = report(NONCE);
      r[view] = [replacement];
      const v = judge(r, { claimed: [UUID1] });
      expect(v.ok).toBe(false);
      expect(v.failures).toContain(view === 'procfs' ? 'procfs_nvml_mismatch' : 'cuda_nvml_mismatch');
    }
  }
  const wrongModel = report(NONCE);
  wrongModel.procfs[0]!.model = 'NVIDIA GeForce RTX 5090';
  expect(judge(wrongModel, { claimed: [UUID1] }).failures).toContain('procfs_nvml_mismatch');
});

test('duplicate entries or conflicting UUID/bus identities cannot satisfy a claimed GPU', () => {
  for (const view of ['nvml', 'procfs', 'cuda'] as const) {
    for (const change of [{}, { uuid: UUID2 }, { bus: '0000:02:00.0' }]) {
      const r = report(NONCE);
      (r[view] as any[]).push({ ...r[view][0], ...change });
      const v = judge(r, { claimed: [UUID1] });
      expect(v.ok).toBe(false);
      expect(v.failures).toContain(view === 'nvml' ? 'duplicate_gpu' : view === 'procfs' ? 'procfs_nvml_mismatch' : 'cuda_nvml_mismatch');
    }
  }
  const duplicateProof = report(NONCE);
  duplicateProof.proofs.push({ ...duplicateProof.proofs[0]! });
  expect(judge(duplicateProof, { claimed: [UUID1] }).failures).toContain('duplicate_gpu_proof');
  const failedProof = report(NONCE, undefined, { proofs: [{ uuid: UUID1, error: 'insufficient_free_vram' }] });
  expect(judge(failedProof, { claimed: [UUID1] }).failures).toContain('proof_failed:insufficient_free_vram');
  expect(judge(report(NONCE), { claimed: [UUID1, UUID1] }).failures).toContain('duplicate_gpu');
});


test('official miner GPU process is allowed without allowing arbitrary Python', () => {
  const r = report(NONCE, [gpu(UUID1, '0000:01:00.0')], {
    gpu_processes: [{ pid: 100, name: 'python', inference: false, miner: true }],
  });
  expect(judge(r, { zdr: true }).ok).toBe(true);
  Object.assign(r.gpu_processes[0], { miner: false });
  expect(judge(r, { zdr: true }).failures).toContain('zdr:foreign_gpu_process');
});

test('foreign process diagnostics keep only bounded names and never enter GPU results', () => {
  const r = report(NONCE, undefined, {
    gpu_processes: [{ pid: 100, name: 'other-engine', inference: false }],
    zdr: ['other-engine', '/private/bin/foo', 'python --secret', 'foo\nbar', 'x'.repeat(100), 'worker.1']
      .map(tool => ({ code: 'foreign_gpu_process', tool })),
  });
  const v = judge(r, { zdr: true });
  expect(v.foreignProcesses).toEqual(['other-engine', 'unknown', 'worker.1']);
  expect(JSON.stringify([v.gpus, v.warnings, v.failures])).not.toContain('other-engine');
  expect(judge(r).foreignProcesses).toEqual(['other-engine']);
  expect(judge(report(NONCE, undefined, {zdr: Array.from({length: 20}, (_, i) =>
    ({code: 'foreign_gpu_process', tool: 'p' + i}))}), {zdr:true}).foreignProcesses).toHaveLength(8);
});

test('only active SSH can reclaim idle rentals after sustained evidence of a move', async()=>{
  const store=new HardwareStore(sql);
  await store.claim(A,[UUID1]);
  await sql`UPDATE subnet_gpu_claims SET last_seen=now()-interval '2 days'`;
  expect(await store.claim(B,[UUID1],true)).toEqual([UUID1]);
  const evidence=async(hours:number,mode:string,ok:boolean,ids:string[])=>sql`
    INSERT INTO subnet_hardware_results(hotkey,mode,ok,gpus,trigger,checked_at)
    VALUES(${A},${mode},${ok},${JSON.stringify(ids.map(uuid=>({uuid})))}::text::jsonb,'random',now()-make_interval(hours=>${hours}))`;
  await evidence(8,'active',true,[UUID2]);
  await evidence(6,'shadow',true,[UUID2]);
  await evidence(5,'active',false,[UUID2]);
  await evidence(4,'active',true,[UUID2,UUID1]);
  expect(await store.claim(B,[UUID1],true)).toEqual([UUID1]);
  await evidence(3,'active',true,[UUID2]);
  expect(await store.claim(B,[UUID1])).toEqual([UUID1]);
  await store.claim(A,[UUID2]);
  expect(await store.claim(B,[UUID1,UUID2],true)).toEqual([UUID2]);
  expect(await store.claim(B,[UUID1],true)).toEqual([]);
  expect(await store.claim(A,[UUID1],true)).toEqual([UUID1]);
});

for (const count of [4,8]) test('1214 accepts fresh claimed '+count+'x only and fails closed after a failure or lost claim', async()=>{
  const {verifiedOperators}=await import('../src/deepseek1214');
  const check=async()=> (await verifiedOperators(sql,[A],Date.now()+30000)).has(A);
  const store=new HardwareStore(sql);
  const gpus=Array.from({length:count},(_,i)=>({uuid:UUID1.slice(0,-1)+i,name:'RTX PRO 6000',
    class:'rtxpro6000',memory_gib:95.5,tflops:100,fill_gbps:100}));
  await store.register(await verifyRegistration(await signed(1,{gpus:gpus.map(g=>g.uuid)})));
  const verdict={ok:true,gpus,failures:[],warnings:[],zdrFailures:[]};
  await store.record(A,'active',verdict,'first');
  expect(await check()).toBe(false);
  await store.claim(A,gpus.map(g=>g.uuid));
  expect(await check()).toBe(true);
  await store.record(A,'active',{...verdict,ok:false},'changed');
  expect(await check()).toBe(false);
});

test('1214 provisional candidate receives an active SSH tick, then launch-only access with no verified slots',async()=>{
  const {Hub}=await import('../src/hub');
  const {DS1214,verifiedOperators}=await import('../src/deepseek1214');
  const cards=Array.from({length:4},(_,i)=>gpu(UUID1.slice(0,-1)+i,'0000:0'+(i+1)+':00.0',
    {name:'NVIDIA RTX PRO 6000 Blackwell',total:95.5*GiB}));
  let count=0;
  const hub=new Hub({deepSeekReady:(_:string,n:number)=>n===count,launchOpen:()=>true,fingerprints:new Map()} as any);
  (hub as any).byHotkey.set(A,{hello:{hotkey:A,gpu_work_devices:4,models:[{id:DS1214,max_model_len:131072}]},
    state:'launch',tier:'open',models:new Map([[DS1214,{verified:false,max:4,active:0}]])});
  const box=new FakeBox(n=>report(n,cards));
  const {store,verifier}=await setup({box,miners:hub.hardwareView().map(v=>({...v,zdr:false}))});
  await store.register(await verifyRegistration(await signed(1,{gpus:cards.map(c=>c.uuid),issued_at:Date.now()+1000})));
  await verifier.tick();
  expect(box.calls).toHaveLength(1);
  expect(await store.latest(A)).toMatchObject({ok:true});
  const sync=async()=>{
    count=(await verifiedOperators(sql,[A],Date.now()+30000)).get(A)?.count??0;
    hub.reconcileDeepSeek();
  };
  await sync();
  expect(hub.deepSeekStatus(A)).toBe('hardware_verified');
  expect(hub.pickLaunch(DS1214,1)).toBe(A);
  expect(hub.miners()).toHaveLength(0);
  expect(hub.loadTestView()).toHaveLength(0);
  await sql`UPDATE subnet_gpu_claims SET hotkey=${B} WHERE uuid=${cards[0]!.uuid}`;
  await sync();
  expect(hub.pickLaunch(DS1214,1)).toBeNull();
  await sql`UPDATE subnet_gpu_claims SET hotkey=${A}`;
  await sql`UPDATE subnet_hardware_results SET gpus=jsonb_set(gpus,'{0,class}','"rtx5090"') WHERE hotkey=${A}`;
  await sync();
  expect(hub.pickLaunch(DS1214,1)).toBeNull();
  await sql`UPDATE subnet_hardware_results SET gpus=jsonb_set(gpus,'{0,class}','"rtxpro6000"'),
    checked_at=now()-interval '25 hours' WHERE hotkey=${A}`;
  await sql`UPDATE subnet_hardware_hosts SET registered_at=now()-interval '26 hours' WHERE hotkey=${A}`;
  await sync();
  expect(hub.pickLaunch(DS1214,1)).toBeNull();
});

// Report limits and worker isolation

test('each evidence channel has a closed upper bound, even when a valid claim is first', () => {
  for (const [channel, limit] of Object.entries({ nvml: 64, procfs: 64, cuda: 64, proofs: 64, gpu_processes: 4096, zdr: 1024 })) {
    const r: any = report(NONCE);
    r[channel] = Array(limit + 1).fill(r[channel][0] ?? { code: 'extra_listener' });
    expect(judge(r, { claimed: [UUID1], samples: [] })).toMatchObject({
      ok: false, failures: ['report_too_large'], gpus: [],
    });
  }
  const nested = report(NONCE);
  nested.nvml[0]!.processes = Array(129).fill({ pid: 100, used: 1 });
  expect(judge(nested).failures).toEqual(['report_too_large']);
  const duplicate = report(NONCE);
  duplicate.gpu_processes.push({ pid: 100, name: 'other', inference: false });
  expect(judge(duplicate, { zdr: true }).ok).toBe(false);
  expect(judge(report(NONCE), { values: Array(513).fill(0) }).ok).toBe(false);
});

test('a supported multi-GPU miner can see extra host devices, but a conflicting last row still fails', async () => {
  const cards = Array.from({ length: 8 }, (_, i) => gpu(UUID1.slice(0, -1) + i, '0000:0' + (i + 1) + ':00.0'));
  const box = new FakeBox(nonce => {
    const r = report(nonce, cards);
    for (let i = 8; i < 64; i++) r.procfs.push({ uuid: UUID2.slice(0, -2) + i.toString(16).padStart(2, '0'),
      model: 'Host GPU', bus: '0000:' + (i + 1).toString(16).padStart(2, '0') + ':00.0' });
    return r;
  });
  const { store, verifier, recorded } = await setup({ box, miners: [{ hotkey: A, capacity: 'm=8', declaredDevices: 8, zdr: true }] });
  await store.register(await verifyRegistration(await signed(1, { gpus: [], issued_at: Date.now() + 1000 })));
  await verifier.tick();
  expect(recorded).toEqual([[A, true, 'hardware:pass']]);
  expect(box.sampleCounts).toEqual([64]);
  expect((await store.latest(A))!.gpus).toHaveLength(8);
  const r = box.build(NONCE);
  r.procfs[63].bus = cards[0]!.bus;
  expect(judge(r).failures).toContain('procfs_nvml_mismatch');
});

test('oversize rejection precedes sampling, gates the miner and defers only its own rapid repeats', async () => {
  let clock = Date.now();
  const box = new FakeBox(n => report(n, undefined, { proofs: Array(65).fill({ uuid: UUID1 }) }));
  const { verifier, store, recorded, setMiners } = await setup({ box, now: () => clock });
  await verifier.tick();
  expect(recorded).toEqual([[A, false, 'hardware:report_too_large']]);
  expect(box.sampleCounts).toEqual([0]);
  expect((await store.latest(A))!.gpus).toEqual([]);
  expect(await sql`SELECT 1 FROM subnet_gpu_claims`).toHaveLength(0);
  await store.register(await verifyRegistration(await signed(1, { issued_at: Date.now() + 1000 })));
  await store.register(await verifyRegistration(await signed(2, { gpus: [UUID2] })));
  setMiners([{ hotkey: A, capacity: 'm=8', zdr: false }, { hotkey: B, capacity: 'm=4', zdr: false }]);
  box.build = n => report(n, [gpu(UUID2, '0000:02:00.0')]);
  clock += 59_999;
  await verifier.tick();
  expect(recorded[1]).toEqual([B, true, 'hardware:pass']);
  expect(box.calls).toHaveLength(2);
  clock++;
  box.build = n => report(n);
  await verifier.tick();
  expect(recorded[2]).toEqual([A, true, 'hardware:pass']);
  expect(box.sampleCounts).toEqual([0, 8, 8]);
});

test('signed registration bursts cannot invalidate another hotkey or replace the stored host on rejection', async () => {
  const config = hardwareConfig({ KITANI_HARDWARE_MODE: 'active', KITANI_HARDWARE_SSH_PUBLIC_KEY: KEY, KITANI_HARDWARE_CHECKER_SOURCES: '198.51.100.1' })!;
  const store = new HardwareStore(sql), url = new URL('http://local/v1/subnet/hardware/register');
  const checker = await loadChecker(), callbacks: string[] = [];
  const post = async (id: number, port: number) => {
    const body = await signed(id, { port, issued_at: Date.now() + port });
    const request = new Request(url, { method: 'POST', body: JSON.stringify(body) });
    return (await hardwareRoutes(request, url, { store, checker, config, resolve: async h => h,
      onRegistered: h => callbacks.push(h) }))!;
  };
  expect((await post(1, 2221)).status).toBe(200);
  expect((await post(1, 2222)).status).toBe(200);
  const blocked = await post(1, 2223);
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
  expect((await store.hosts())[0]!.port).toBe(2222);
  expect((await post(2, 2224)).status).toBe(200);
  expect(callbacks).toEqual([A, A, B]);
});

function transcript(chunks: Uint8Array[], status = 0) {
  const writes: string[] = [];
  const proc = {
    killed: false, closed: false, writes,
    stdout: new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } }),
    stdin: { write(s: string) { writes.push(s); }, end() { proc.closed = true; } },
    exited: Promise.resolve(status), kill() { this.killed = true; },
  };
  return proc;
}

test('SSH transcript limits are cumulative, byte accurate, and abort instead of accepting a prefix', async () => {
  const bytes = Buffer.from('hash\nGPU ü\nanswer\n');
  const ok = transcript([bytes.subarray(0, 10), bytes.subarray(10)]);
  expect(await collect(ok, async l => l === 'GPU ü' ? 'challenge' : undefined)).toEqual(['hash', 'GPU ü', 'answer']);
  expect(ok.writes).toEqual(['challenge\n']);
  expect(ok.closed).toBe(true);
  const half = Buffer.alloc(MAX_CHECK_BYTES / 2, 97);
  half[half.length - 1] = 10;
  expect(await collect(transcript([half, half]), () => undefined)).toHaveLength(2);
  for (const chunks of [[half, half, Buffer.from('\n')], [Buffer.from('a\nb\nc\nd\n')], [Buffer.from('a\nb\nc\ntail')]]) {
    const bad = transcript(chunks);
    await expect(collect(bad, () => undefined)).rejects.toThrow();
    expect(bad.closed && bad.killed).toBe(true);
  }
  await expect(collect(transcript([bytes], 1), () => undefined)).rejects.toThrow();
});

test('worker separates concurrent reports, rejects malformed evidence and never skips a proof', async () => {
  const good = JSON.stringify(report(NONCE));
  const prepared = await Promise.all(Array.from({length: 16}, (_, i) =>
    checkReport({ phase: 'challenge', report: i % 2 ? good : '{', nonce: NONCE })));
  for (const [i, result] of prepared.entries()) {
    expect(result).toMatchObject(i % 2 ? { devices: [UUID1] } : { ok: false, failures: ['bad_report'] });
  }
  const context = { nonce: NONCE, claimed: [UUID1], idle: true, zdr: false, samples: pickSamples([UUID1]) };
  for (const values of [[], Array(513).fill(0)]) {
    const answer = JSON.stringify({ type: 'samples', values });
    expect(await checkReport({ phase: 'verify', report: good, answer, context })).toMatchObject({ok: false});
  }
});

test('a rejected report stays a failed gate and cannot retain ZDR by closing SSH early', async () => {
  await enableZdr(sql, A, hotkeyOf(9));
  const box = new FakeBox(n => report(n, undefined, { zdr: Array(1025).fill({ code: 'extra_listener' }) }));
  const run = box.run.bind(box);
  box.run = async (...args) => { await run(...args); throw new Error('interrupted'); };
  const { verifier, recorded } = await setup({ box, miners: [{ hotkey: A, capacity: 'm=4', zdr: true }] });
  await verifier.tick();
  expect(box.sampleCounts).toEqual([0]);
  expect(recorded[0]).toEqual([A, false, 'hardware:report_too_large,zdr:zdr_scan_missing']);
  expect((await sql`SELECT enabled,operator_blocked FROM subnet_zdr_providers WHERE hotkey=${A}`)[0])
    .toEqual({ enabled: false, operator_blocked: true });
  expect(await sql`SELECT 1 FROM subnet_gpu_claims`).toHaveLength(0);
});

test('an ordinary transport failure during proof delivery grants no credit and is not a ZDR finding', async () => {
  await enableZdr(sql, A, hotkeyOf(9));
  const box = new FakeBox();
  const run = box.run.bind(box);
  box.run = async (...args) => { await run(...args); throw new Error('interrupted'); };
  const { verifier, recorded } = await setup({ box, miners: [{ hotkey: A, capacity: 'm=4', zdr: true }] });
  await verifier.tick();
  expect(recorded[0]).toEqual([A, false, 'hardware:incomplete_proof']);
  expect((await sql`SELECT enabled,operator_blocked FROM subnet_zdr_providers WHERE hotkey=${A}`)[0])
    .toEqual({ enabled: true, operator_blocked: false });
  expect(await sql`SELECT 1 FROM subnet_gpu_claims`).toHaveLength(0);
});

test('a local worker outage retries promptly without issuing a pass, a penalty or a GPU claim', async () => {
  const box = new FakeBox();
  const run = box.run.bind(box);
  box.run = async () => { throw new WorkerUnavailable('simulated worker outage'); };
  const { verifier, recorded, store } = await setup({ box });
  await verifier.tick();
  expect(recorded).toEqual([]);
  expect(await store.latest(A)).toBeNull();
  expect(await sql`SELECT 1 FROM subnet_gpu_claims`).toHaveLength(0);
  box.run = run;
  await verifier.tick();
  expect(recorded).toEqual([[A, true, 'hardware:pass']]);
});
