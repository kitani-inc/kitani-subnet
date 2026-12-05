/**
 * Compare independently verified work across actual GPU placements. Each peer is
 * one independent worker session. Admission and chain registration are outside
 * this harness; the work verifier receives only the session and proof frames.
 * Install gateway and miner dependencies, then run on an idle, two-GPU host:
 *   bun gateway/tools/capacity-trial.ts
 * For a remote backend, append the command and its arguments, e.g.:
 *   bun gateway/tools/capacity-trial.ts ssh gpu python3 -u /path/to/gpu_capacity_trial.py
 * The worker and benchmark Python script must be available on that host.
 * Set KITANI_TRIAL_CASE to one placement and KITANI_TRIAL_ROUNDS=1 for a smoke test.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { GPU_WORK_MAX_PRODUCTS, GpuWorkVerifier, type GpuWorkResult } from '../src/gpu-work';

type Peer = {key: number; result?: GpuWorkResult; nonce?: string; pending: number; submitted: number;
  commitMs: number | null; workerMs: number | null; workerCpuMs: number | null};
const command = process.argv.length > 2 ? process.argv.slice(2) :
  ['python3', '-u', fileURLToPath(new URL('../../e2e/gpu_capacity_trial.py', import.meta.url))];
const child = spawn(command[0], command.slice(1), {stdio: ['pipe', 'pipe', 'inherit']});
const lines = createInterface({input: child.stdout});
const exit = once(child, 'close');
const inputError = new Promise<never>((_, reject) => {
  child.on('error', reject);
  child.stdin.on('error', reject);
  child.once('close', code => reject(Error(`GPU backend closed with status ${code}`)));
});
let ready: (devices: string[]) => void;
const boot = new Promise<string[]>(resolve => { ready = resolve; });
let fail: (reason: Error) => void;
const failed = new Promise<never>((_, reject) => { fail = reject; });
let peers = new Map<number, Peer>();
let started = 0;
let onProgress = () => {};
const verifier = new GpuWorkVerifier<Peer>({onResult(peer, result) {
  peer.result = result;
  onProgress();
}});
lines.on('line', raw => {
  try {
    const msg = JSON.parse(raw);
    if (msg.error) throw Error(msg.error);
    if (msg.ready) return ready(msg.ready);
    const peer = peers.get(msg.key);
    if (!peer) throw Error('Message from unexpected worker');
    if (msg.ack === peer.nonce) {
      if (msg.phase === 'gpu_work_challenge') {
        peer.workerMs = msg.wallMs;
        peer.workerCpuMs = msg.cpuMs;
      }
      peer.pending--;
      onProgress();
    } else if (msg.frame?.nonce === peer.nonce) {
      if (msg.frame.type === 'gpu_work_commit') {
        peer.submitted = msg.frame.roots.length;
        peer.commitMs = Math.round(performance.now() - started);
      }
      verifier.receive(peer, msg.frame);
    } else throw Error('Unexpected worker message or nonce');
  } catch (err) { fail(err as Error); }
});

async function wave(name: string, keys: number[], round: number) {
  peers = new Map(keys.map(key => [key, {key, pending: 0, submitted: 0, commitMs: null, workerMs: null, workerCpuMs: null}]));
  let complete: () => void;
  const done = new Promise<void>(resolve => { complete = resolve; });
  onProgress = () => { if ([...peers.values()].every(p => p.result && p.pending === 0)) complete(); };
  const cpu = process.cpuUsage();
  started = performance.now();
  const startedAt = new Date().toISOString();
  let componentsPerProduct: number | undefined;
  for (const peer of peers.values()) {
    const nonce = verifier.begin(peer, frame => {
      if (frame.type === 'gpu_work_challenge' && 'batch' in frame) componentsPerProduct = Number(frame.batch);
      peer.pending++;
      child.stdin.write(JSON.stringify({key: peer.key, frame}) + '\n');
    });
    if (!nonce) throw Error('Verifier refused to start a participant');
    peer.nonce = nonce;
  }
  const timeout = setTimeout(() => fail(Error('Challenge wave failed to settle within 60 seconds')), 60_000);
  try { await done; } finally { clearTimeout(timeout); }
  const elapsedMs = Math.round(performance.now() - started);
  const verifierCpu = process.cpuUsage(cpu);
  const verifierCpuMs = Math.round((verifierCpu.system + verifierCpu.user) / 1000);
  const results = [...peers.values()].map(p => ({key: p.key, status: p.result!.status,
    batch: p.result!.batch, submitted: p.submitted, verified: p.result!.products, commitMs: p.commitMs, workerMs: p.workerMs, workerCpuMs: p.workerCpuMs, elapsedMs: p.result!.elapsedMs}));
  const verified = results.reduce((n, r) => n + (r.status === 'verified' ? r.verified : 0), 0);
  const incomplete = results.some(r => r.status !== 'verified');
  const atCeiling = results.some(r => r.verified === GPU_WORK_MAX_PRODUCTS);
  const comparable = !incomplete && !atCeiling;
  console.log(JSON.stringify({round, scenario: name, startedAt, componentsPerProduct, comparable, elapsedMs, verifierCpuMs, verified, results}));
}

async function trial() {
  const all = [
    {name: 'one_wallet_one_gpu', devices: [[0]]},
    {name: 'ten_wallets_one_gpu', devices: Array.from({length: 10}, () => [0])},
    {name: 'one_wallet_two_gpus', devices: [[0, 1]]},
    {name: 'two_wallets_two_gpus', devices: [[0], [1]]},
  ];
  const selected = process.env.KITANI_TRIAL_CASE ? all.filter(c => c.name === process.env.KITANI_TRIAL_CASE) : all;
  if (!selected.length) throw Error('Unknown KITANI_TRIAL_CASE');
  let key = 0;
  const cases = selected.map(c => ({name: c.name, keys: c.devices.map(() => key++)}));
  child.stdin.write(JSON.stringify({placements: selected.flatMap(c => c.devices)}) + '\n');
  console.log(JSON.stringify({devices: await boot}));
  const rounds = Number(process.env.KITANI_TRIAL_ROUNDS ?? 3);
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw Error('KITANI_TRIAL_ROUNDS must be a positive integer');
  const nextStart = new Map<string, number>();
  for (let round = 0; round < rounds; round++) {
    for (let step = 0; step < cases.length; step++) {
      const {name, keys} = cases[(step + round) % cases.length];
      const wait = (nextStart.get(name) ?? 0) - performance.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      nextStart.set(name, performance.now() + 61_000);
      await wave(name, keys, round + 1);
    }
  }
}
try { await Promise.race([trial(), inputError, failed]); }
finally { child.stdin.end(); await exit; }
