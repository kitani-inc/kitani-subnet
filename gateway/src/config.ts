import { readFileSync, existsSync } from 'node:fs';

function secret(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  const file = process.env[name + '_FILE'] ?? `/run/secrets/${name.toLowerCase()}`;
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : undefined;
}

export interface Config {
  databaseUrl: string;
  production: boolean;
  port: number;
  netuid: number;
  /** Require TEE attestation before admitting a miner. Only false in development. */
  tee: boolean;
  attestUrl: string;
  /** Hex ed25519 private key (32-byte seed) that signs epoch results. */
  epochSigningKey: string;
  ownerHotkey: string;
  epochBlocks: number;
  /** Seconds between liveness probes and between model-verification probes. */
  livenessSeconds: number;
  verifySeconds: number;
  attestationTtlSeconds: number;
  /** Accept non-TEE miners for customers who opt in with X-Kitani-Tier: open. */
  openTier: boolean;
  /** Tier for requests without X-Kitani-Tier. 'open' = open-tier-only launch: any admitted miner serves. */
  defaultTier: 'private' | 'open';
  /** Share of requests re-run by a verifier, and share of verifier assignments that are known-answer tests. */
  spotRate: number;
  knownAnswerRate: number;
  /** Kitani-run OpenAI-compatible endpoint that settles disputed spot checks. Optional. */
  referenceUrl?: string;
  referenceKey?: string;
  metricsToken?: string;
  trustProxy: boolean;
  /** Shared secret api2 presents when sending requests (secret kitani_subnet_internal_key). */
  internalKey?: string;
  /** PEM CA for the database's TLS certificate (secret postgres_ca); required for sslmode=verify-full. */
  databaseCa?: string;
}

function rate(v: string | undefined, fallback: number) {
  const n = v === undefined ? fallback : Number(v);
  if (!(n >= 0 && n <= 1)) throw new Error(`rate must be between 0 and 1, got ${v}`);
  return n;
}

function defaultTier(env: Record<string, string | undefined>): 'private' | 'open' {
  const v = env.KITANI_SUBNET_DEFAULT_TIER ?? 'private';
  if (v !== 'private' && v !== 'open') throw new Error('KITANI_SUBNET_DEFAULT_TIER must be private or open');
  if (v === 'open' && env.KITANI_SUBNET_OPEN_TIER !== '1') throw new Error('KITANI_SUBNET_DEFAULT_TIER=open needs KITANI_SUBNET_OPEN_TIER=1');
  return v;
}

export function loadConfig(env = process.env): Config {
  const databaseUrl = secret('DATABASE_URL');
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const production = env.KITANI_SUBNET_PRODUCTION === '1';
  const tee = env.KITANI_SUBNET_TEE !== 'off';
  if (production && !tee) throw new Error('TEE attestation cannot be disabled in production');
  const epochSigningKey = secret('KITANI_SUBNET_EPOCH_KEY');
  if (!epochSigningKey || !/^[0-9a-f]{64}$/.test(epochSigningKey)) throw new Error('KITANI_SUBNET_EPOCH_KEY must be a 32-byte hex seed');
  return {
    databaseUrl, production, tee,
    port: Number(env.PORT ?? 8090),
    netuid: Number(env.KITANI_SUBNET_NETUID ?? 132),
    attestUrl: env.KITANI_SUBNET_ATTEST_URL ?? 'http://127.0.0.1:8091',
    epochSigningKey,
    ownerHotkey: env.KITANI_SUBNET_OWNER_HOTKEY ?? '',
    epochBlocks: Number(env.KITANI_SUBNET_EPOCH_BLOCKS ?? 360),
    livenessSeconds: Number(env.KITANI_SUBNET_LIVENESS_SECONDS ?? 300),
    verifySeconds: Number(env.KITANI_SUBNET_VERIFY_SECONDS ?? 1800),
    attestationTtlSeconds: Number(env.KITANI_SUBNET_ATTESTATION_TTL ?? 6 * 3600),
    openTier: env.KITANI_SUBNET_OPEN_TIER === '1',
    defaultTier: defaultTier(env),
    spotRate: rate(env.KITANI_SUBNET_SPOT_RATE, 0.03),
    knownAnswerRate: rate(env.KITANI_SUBNET_KNOWN_ANSWER_RATE, 0.1),
    referenceUrl: env.KITANI_SUBNET_REFERENCE_URL || undefined,
    referenceKey: secret('KITANI_SUBNET_REFERENCE_KEY'),
    metricsToken: secret('KITANI_SUBNET_METRICS_TOKEN'),
    trustProxy: env.KITANI_SUBNET_TRUST_PROXY === '1',
    databaseCa: secret('POSTGRES_CA'),
    internalKey: secret('KITANI_SUBNET_INTERNAL_KEY'),
  };
}
