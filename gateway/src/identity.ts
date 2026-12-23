import { createHash, randomBytes } from 'node:crypto';
import { cryptoWaitReady, signatureVerify, decodeAddress } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';

import { DS1214, validSize } from './deepseek1214';

export const ready = cryptoWaitReady();

export const sha256hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

/** One-time challenges. Each nonce is valid once, for `ttlMs`. */
export class Challenges {
  private open = new Map<string, number>();
  constructor(private ttlMs = 60_000, private now = () => Date.now()) {}
  issue() {
    this.sweep();
    const nonce = randomBytes(32).toString('hex');
    this.open.set(nonce, this.now() + this.ttlMs);
    return nonce;
  }
  /** Consume a nonce. Returns false if unknown, expired or already used. */
  consume(nonce: string) {
    const expires = this.open.get(nonce);
    this.open.delete(nonce);
    return expires !== undefined && expires >= this.now();
  }
  private sweep() { const t = this.now(); for (const [n, e] of this.open) if (e < t) this.open.delete(n); }
}

import {STABLE} from './rollout';
export const RECOMMENDED_MINER_VERSION = STABLE.version;

export type Tier = 'private' | 'open';
export interface Hello {
  serving_probe_v1?: boolean;
  gpu_work_v1?: boolean;
  gpu_work_devices?: number;
  open_gpu_pilot?: boolean;
  open_gpu_refresh?: boolean;
  type: 'hello'; hotkey: string; session_key: string;
  models: { id: string; max_concurrency: number; max_model_len?: number }[];
  /** 'private' = TEE-attested (default). 'open' = any GPU, model-verified and spot-checked only. */
  tier?: Tier;
  version: string; signature: string;
  /** Self-reported GPU model, e.g. 'rtx5090'. Unverified: only picks which reference may be seeded. */
  gpu_class?: string;
}

/** The tier is signed too, so nobody between miner and gateway can downgrade or upgrade it. */
export const helloMessage = (nonce: string, h: Pick<Hello, 'hotkey' | 'session_key' | 'models' | 'tier' | 'gpu_work_v1' | 'gpu_work_devices' | 'serving_probe_v1'>) =>
  `kitani-subnet/v1/hello|${nonce}|${h.hotkey}|${h.session_key}|${sha256hex(JSON.stringify(h.models))}|${h.tier ?? 'private'}${h.gpu_work_v1 === true ? '|gpu_work_v1' : ''}${h.gpu_work_devices === undefined ? '' : '|' + h.gpu_work_devices}${h.serving_probe_v1 === true ? '|serving_probe_v1' : ''}`;

/** Expected TDX report_data: binds the quote to this challenge and this session key. */
export const reportData = (nonce: string, sessionKey: string) =>
  sha256hex(`kitani-subnet/v1/attest|${nonce}|${sessionKey}`) + '0'.repeat(64);

export function validHotkey(address: string) {
  try { return decodeAddress(address).length === 32; } catch { return false; }
}

/** Verify a hello frame's sr25519 signature by the hotkey over the challenge. */
export async function verifyHello(nonce: string, hello: Hello) {
  await ready;
  const assignmentOnly = hello.tier === 'open' && Array.isArray(hello.models) && hello.models.length === 1 &&
    hello.models[0]?.id === DS1214 && validSize(hello.gpu_work_devices ?? 0);
  if (hello.gpu_work_devices !== undefined && ((!assignmentOnly && hello.gpu_work_v1 !== true) || !Number.isInteger(hello.gpu_work_devices) ||
      hello.gpu_work_devices < 1 || hello.gpu_work_devices > 16)) return false;
  if (hello.gpu_work_v1 !== undefined && typeof hello.gpu_work_v1 !== 'boolean') return false;
  if (hello.serving_probe_v1 !== undefined && typeof hello.serving_probe_v1 !== 'boolean') return false;
  if (!validHotkey(hello.hotkey) || !/^[0-9a-f]{64}$/.test(hello.session_key)) return false;
  if (!/^(0x)?[0-9a-f]{128}$/.test(hello.signature)) return false;
  if (hello.tier !== undefined && hello.tier !== 'private' && hello.tier !== 'open') return false;
  if (hello.gpu_class !== undefined && (typeof hello.gpu_class !== 'string' || !/^[a-z0-9]{0,40}$/.test(hello.gpu_class))) return false;
  if (!Array.isArray(hello.models) || !hello.models.length || hello.models.length > 16) return false;
  for (const m of hello.models) if (typeof m?.id !== 'string' || !Number.isInteger(m.max_concurrency) || m.max_concurrency < 1 || m.max_concurrency > 256 || (m.max_model_len !== undefined && (!Number.isSafeInteger(m.max_model_len) || m.max_model_len < 1))) return false;
  const sig = hello.signature.startsWith('0x') ? hello.signature : '0x' + hello.signature;
  try {
    const result = signatureVerify(helloMessage(nonce, hello), sig, u8aToHex(decodeAddress(hello.hotkey)));
    return result.isValid && result.crypto === 'sr25519';
  } catch { return false; }
}
