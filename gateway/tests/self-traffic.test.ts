import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { encodeAddress } from '@polkadot/util-crypto';
import { Epochs, computeWeights, ownersFrom } from '../src/scoring';
import { isBlockedMiner, parseAvoidWallets, refreshMinerBans, startMinerBanRefresh, setDatabaseBans } from '../src/miner-bans';
import { readinessEvidence } from '../src/reward-readiness';
import { initializeTestDatabase, testDatabase } from './db';

const sql = testDatabase(), start = Date.UTC(2026, 11, 2);
const address = (n: number) => encodeAddress(new Uint8Array(32).fill(n), 42);
const [SELF, HONEST, SELF_COLD, HONEST_COLD, OTHER] = [1, 2, 3, 4, 5].map(address);
let now = start;
beforeEach(async () => { now = start; setDatabaseBans([], []); await initializeTestDatabase(sql); });
afterEach(() => setDatabaseBans([], []));
afterAll(() => sql.close());

async function epochWith(jobs: [string, string, string, number][]) {
  const e = new Epochs(sql, '55'.repeat(32), 132, 360, 'OWNER', () => now), epoch = e.current();
  await sql`INSERT INTO api_keys(id,user_id) VALUES ('k_att','attacker'),('k_h1','u1'),('k_h2','u2'),('k_h3','u3'),('k_h4','u4')`;
  for (const [job, hotkey, key, usd] of jobs) {
    await e.recordServed(job, hotkey, 'm');
    await sql`INSERT INTO jobs(id,status,charged_cost_usd,api_key_id) VALUES(${job},'completed',${usd},${key})`;
  }
  for (const [h, cold] of [[SELF, SELF_COLD], [HONEST, HONEST_COLD]] as const)
    for (let i = 0; i < 13; i++) await e.recordCheck(h, 'liveness', true, 'm', readinessEvidence(cold, 900, '0.2.5'));
  now += 360 * 12 * 1000;
  return { e, epoch };
}
const honestJobs: [string, string, string, number][] = [['h1', HONEST, 'k_h1', 5], ['h2', HONEST, 'k_h2', 5], ['h3', SELF, 'k_h3', 5], ['h4', HONEST, 'k_h4', 5]];

test('jobs paid by an account linked to the serving coldkey earn the miner nothing; its other jobs still count', async () => {
  const { e, epoch } = await epochWith([...honestJobs, ['a1', SELF, 'k_att', 5], ['a2', SELF, 'k_att', 5], ['a3', HONEST, 'k_att', 5]]);
  await sql`INSERT INTO subnet_customer_wallets VALUES ('attacker', ${SELF_COLD})`;
  const result = JSON.parse((await e.close(epoch)).payload);
  expect(result.self_traffic).toEqual({ excluded_jobs: 2, excluded_usd: 10 });
  // SELF keeps only the honest customer's $5; the attacker's job on an unrelated miner still counts.
  expect(result.stats[SELF].usd).toBeCloseTo(5);
  expect(result.stats[HONEST].usd).toBeCloseTo(20);
});

test('a direct hotkey link (a TAO payment sent from the hotkey) excludes the same way', async () => {
  const { e, epoch } = await epochWith([...honestJobs, ['a1', SELF, 'k_att', 5]]);
  await sql`INSERT INTO subnet_customer_wallets VALUES ('attacker', ${SELF})`;
  const result = JSON.parse((await e.close(epoch)).payload);
  expect(result.self_traffic.excluded_jobs).toBe(1);
  expect(result.stats[SELF].usd).toBeCloseTo(5);
});

test('unlinked accounts are untouched and the signed payload keeps its old shape', async () => {
  const { e, epoch } = await epochWith([...honestJobs, ['a1', SELF, 'k_att', 5]]);
  await sql`INSERT INTO subnet_customer_wallets VALUES ('attacker', ${OTHER})`;
  const result = JSON.parse((await e.close(epoch)).payload);
  expect(result.self_traffic).toBeUndefined();
  expect(result.stats[SELF].usd).toBeCloseTo(10);
});

test('a coldkey ban from the api2 table gates every hotkey of that coldkey and zeroes its weight', async () => {
  const { e, epoch } = await epochWith(honestJobs);
  await sql`INSERT INTO subnet_miner_bans(account,kind) VALUES (${SELF_COLD},'coldkey'),(${OTHER},'hotkey')`;
  await sql`INSERT INTO subnet_miner_bans(account,kind,lifted_at) VALUES (${HONEST_COLD},'coldkey',now())`;
  expect(await refreshMinerBans(sql)).toBe(true);
  expect(isBlockedMiner(SELF, SELF_COLD)).toBe(true);
  expect(isBlockedMiner(SELF)).toBe(false);          // the coldkey must be known
  expect(isBlockedMiner(OTHER)).toBe(true);
  expect(isBlockedMiner(HONEST, HONEST_COLD)).toBe(false); // a lifted ban no longer applies
  const result = JSON.parse((await e.close(epoch)).payload);
  expect(result.stats[SELF].gated).toBe(true);
  expect(result.weights.map((w: any) => w.hotkey)).toEqual([HONEST]);
  expect(await refreshMinerBans(sql)).toBe(false);
});

test('a permanent provider ban blocks a coldkey after an independent API ban is lifted', async () => {
  await sql`CREATE TABLE IF NOT EXISTS provider_identity_bans(coldkey text PRIMARY KEY, reviewed_by text NOT NULL, reason text NOT NULL)`;
  await sql`INSERT INTO provider_identity_bans(coldkey, reviewed_by, reason) VALUES (${SELF_COLD}, 'test reviewer', 'reviewed fixture')`;
  try {
    await sql`INSERT INTO subnet_miner_bans(account,kind,lifted_at) VALUES (${SELF_COLD},'coldkey',now())`;
    await refreshMinerBans(sql);
    expect(isBlockedMiner(SELF, SELF_COLD)).toBe(true);
    expect(isBlockedMiner(HONEST, HONEST_COLD)).toBe(false);
  } finally {
    await sql`DELETE FROM provider_identity_bans WHERE coldkey = ${SELF_COLD}`;
  }
});

test('without api2 migration 028 nothing is excluded and bans come from the environment only', async () => {
  await sql`DROP TABLE subnet_customer_wallets`; await sql`DROP TABLE subnet_miner_bans`;
  try {
    expect(await refreshMinerBans(sql)).toBe(false);
    const { e, epoch } = await epochWith([...honestJobs, ['a1', SELF, 'k_att', 5]]);
    const result = JSON.parse((await e.close(epoch)).payload);
    expect(result.stats[SELF].usd).toBeCloseTo(10);
  } finally { await sql.unsafe(await Bun.file(new URL('./api-schema.sql', import.meta.url)).text()); }
});

test('owners come from liveness readiness evidence; computeWeights gates a banned coldkey', () => {
  const checks = [{ hotkey: 'A', kind: 'liveness', ok: true, detail: readinessEvidence(SELF_COLD, 100, '0.2.5') },
    { hotkey: 'B', kind: 'liveness', ok: true, detail: readinessEvidence(HONEST_COLD, 100, '0.2.5') },
    { hotkey: 'C', kind: 'liveness', ok: true, detail: readinessEvidence(SELF_COLD, 100, '0.2.5', true) }];
  const owners = ownersFrom(checks);
  expect([...owners]).toEqual([['A', SELF_COLD], ['B', HONEST_COLD]]);  // a changed owner is not trusted
  setDatabaseBans([], [SELF_COLD]);
  const { weights, stats } = computeWeights(checks, [{ hotkey: 'A', usd: 10, customer: 'x' }], 'OWNER', [], false, 1, owners);
  expect(stats.A!.gated).toBe(true);
  expect(weights.map(w => w.hotkey)).toEqual(['B', 'C']);
});

test('avoid-wallet headers are SS58 only and bounded', () => {
  expect([...parseAvoidWallets(null)]).toEqual([]);
  expect([...parseAvoidWallets(` ${SELF},${SELF_COLD} `)]).toEqual([SELF, SELF_COLD]);
  expect(() => parseAvoidWallets(SELF + ',nope')).toThrow();
  expect(() => parseAvoidWallets(Array.from({ length: 65 }, (_, i) => address(i + 10)).join(','))).toThrow();
});


test('startup waits for database bans and propagates an initial read failure', async () => {
  await sql`INSERT INTO subnet_miner_bans(account,kind) VALUES (${SELF},'hotkey')`;
  const stop = await startMinerBanRefresh(sql, () => {}, 60000);
  try { expect(isBlockedMiner(SELF)).toBe(true); } finally { stop(); }
  const failure = (async () => { throw Error('test database unavailable'); }) as any;
  await expect(startMinerBanRefresh(failure, () => {}, 60000)).rejects.toThrow('test database unavailable');
  expect(isBlockedMiner(SELF)).toBe(true);
});

test('concurrent reads recover missed epochs once in order and leave signed results alone', async () => {
  const { e, epoch } = await epochWith(honestJobs);
  await e.close(epoch);
  now += 2 * 360 * 12000;
  const calls: number[] = [];
  const close = e.close.bind(e);
  e.close = async n => { calls.push(n); return close(n); };
  expect((await e.lastSigned()).epoch).toBe(epoch);
  const results = await Promise.all(Array.from({ length: 15 }, () => e.latest(0)));
  expect(results.every(r => r.epoch === epoch + 2 && r.signature === results[0]!.signature)).toBe(true);
  await e.latest(0);
  expect(calls).toEqual([epoch + 1, epoch + 2]);
});

test('settlement retries after a transient error without losing the previous signature', async () => {
  const { e, epoch } = await epochWith(honestJobs);
  const close = e.close.bind(e);
  const prior = await close(epoch);
  now += 360 * 12000;
  e.close = async () => { throw new Error('timeout'); };
  await expect(e.latest(0)).rejects.toThrow('timeout');
  expect((await e.lastSigned()).signature).toBe(prior.signature);
  e.close = close;
  expect((await e.latest(0)).epoch).toBe(epoch + 1);
});
