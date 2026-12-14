import { afterAll, beforeAll, expect, test } from 'bun:test';
import { loadQualificationEvidence } from '../src/qualification-evidence';
import { initializeTestDatabase, testDatabase } from './db';

const sql = testDatabase();
const now = Date.parse('2026-12-14T19:00:00Z'), epochMs = 4_320_000;
const ago = (minutes: number) => new Date(now - minutes * 60_000);
const owner = '5'.repeat(48);

beforeAll(async () => {
  await initializeTestDatabase(sql);
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS subnet_funding_events (
    id bigserial PRIMARY KEY, job_id text NOT NULL, delta bigint NOT NULL, funded_at timestamptz NOT NULL, occurred_at timestamptz NOT NULL
  ); TRUNCATE subnet_funding_events;`);
  await sql`INSERT INTO api_keys(id,user_id) VALUES ('one','customer-secret'),('two','customer-secret'),('three','other'),('self','linked')`;
  await sql`INSERT INTO subnet_customer_wallets(user_id,wallet) VALUES('linked','miner-wallet')`;
  async function serve(id: string, age: number, key = 'one', hotkey = 'a', zdr = false, status = 'completed', charge = 1) {
    const at = ago(age);
    await sql`INSERT INTO jobs(id,status,charged_cost_usd,api_key_id) VALUES (${id},${status},${charge},${key})`;
    await sql`INSERT INTO subnet_served(job_id,hotkey,model,created_at,epoch,usd,zdr)
      VALUES (${id},${hotkey},'model',${at},${Math.floor(+at / epochMs)},1,${zdr})`;
    if (id !== 'unfunded') await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at)
      VALUES (${id},10,${at},${at})`;
  }
  await serve('first', 5);
  await serve('second', 60, 'two');
  await serve('other', 100, 'three');
  await serve('private', 1, 'one', 'a', true);
  await serve('offline', 40, 'three', 'b');
  await serve('unfunded', 3);
  await serve('failed', 10, 'one', 'a', false, 'failed');
  await serve('free', 10, 'one', 'a', false, 'completed', 0);
  await serve('reversed', 10);
  await serve('self', 10, 'self');
  await serve('expired', 1441);
  await serve('future', 0);
  await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at)
    VALUES ('reversed',-10,${ago(10)},${ago(1)}),('first',-2,${ago(5)},${ago(1)})`;
  for (const age of [1450, 100, 12, 4, 2, 1]) {
    const at = ago(age);
    await sql`INSERT INTO subnet_checks(hotkey,model,epoch,kind,ok,created_at,detail)
      VALUES ('a','model',${Math.floor(+at / epochMs)},'liveness',${age !== 1},${at},
        ${'readiness_v1=' + (age === 2 ? owner : '6'.repeat(48)) + ',foo'})`;
  }
  await sql`INSERT INTO subnet_checks(hotkey,model,epoch,kind,ok,created_at)
      VALUES ('offline','model',${Math.floor(+ago(80) / epochMs)},'liveness',true,${ago(80)})`;
});
afterAll(async () => { await sql.close(); });

test('net paid, completed, unrelated jobs only, including disconnected miners in demand', async () => {
  const evidence = await loadQualificationEvidence(sql, now, ['miner-wallet'], 300,
    {'a|second-model': ago(5).toISOString(),'new|model': ago(10).toISOString()}, epochMs);
  expect(evidence.demand.find(d => !d.zdr)?.count).toBe(3);
  expect(evidence.demand.find(d => d.zdr)?.count).toBe(1);
  const open = (key: string) => evidence.miners.find(m => !m.zdr && m.model==='model' && m.hotkey === key);
  expect(open('a')).toMatchObject({owner, completed: 2,
    onlineBuckets: [12, 2].map(age => Math.floor(+ago(age)/300000)), onlineSeconds: 600, dayOnlineSeconds: 900});
  expect(evidence.miners.find(m=>m.model==='second-model')).toMatchObject({completed:0,onlineSeconds:600,dayOnlineSeconds:300});
  expect(open('b')?.completed).toBe(1);
  expect(open('offline')).toMatchObject({completed: 0, dayOnlineSeconds: 300});
  expect(open('new')).toMatchObject({completed: 0, onlineSeconds: 0});
  expect(JSON.stringify(evidence)).not.toContain('customer-secret');
});

test('registration cutoff only affects day stats and never shrinks observed hourly traffic', async () => {
  const {miners} = await loadQualificationEvidence(sql, now, ['miner-wallet'], 300,
    {'a|model': ago(3).toISOString()}, epochMs);
  expect(miners.find(m => m.hotkey === 'a' && !m.zdr)).toMatchObject({
    completed: 2,
    onlineSeconds: 600, dayOnlineSeconds: 300});
  expect(miners.find(m => m.hotkey === 'a' && m.zdr)?.completed).toBe(1);
});
