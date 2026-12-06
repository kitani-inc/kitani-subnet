import { afterAll, beforeAll, expect, test } from 'bun:test';
import { allocateRewards, minerPoolQuote, rewardMode, rewardSettlement, storeCapacityWindow } from '../src/miner-rewards';
import { Epochs } from '../src/scoring';
import { initializeTestDatabase, testDatabase } from './db';

test('capacity is independent of spend, split hotkeys cannot double the same measured rate, and unearned usage burns', () => {
  const calc = (parts: number[], cash: bigint) =>
    allocateRewards(
      100_000_000n,
      [
        ...parts.map((capacity, i) => ({ hotkey: 'a' + i, capacity, cash: i === 0 ? cash : 0n, debit: 0n })),
        { hotkey: 'b', capacity: 100, cash: 0n, debit: 0n },
      ],
      'owner',
    );
  const one = calc([100], 0n),
    ten = calc(Array(10).fill(10), 10_000_000n);
  expect(one.accounts[0].base).toBe(37_500_000n);
  expect(
    ten.accounts.filter((a) => a.hotkey.startsWith('a')).reduce((s, a) => s + a.base + a.usage, 0n),
  ).toBe(44_500_000n);
  expect(ten.burned).toBe(18_000_000n);
  expect(ten.weights.reduce((n, w) => n + w.weight, 0)).toBeCloseTo(1, 10);
  expect(calc([100], 100_000_000n).accounts[0].usage).toBe(25_000_000n);
  expect(allocateRewards(100n, [], 'owner').weights).toEqual([{ hotkey: 'owner', weight: 1 }]);
  expect(() => rewardMode('active')).toThrow();
});
test('only fresh positive miner pool quotes on SN132 in burn mode are accepted', () => {
  const now = Date.now(),
    time = new Date(now).toISOString(),
    m = {
      netuid: 132,
      warehouse_as_of_time: time,
      subnet_data: { incentive_burn_mode: 'burn', owner_coldkey: 'owner' },
      emissions: { miner_emissions_24h_tao: '10' },
    };
  expect(minerPoolQuote(m, { time, price: '150' }, now, 4320000).pool).toBe(75_000_000);
  expect(() => minerPoolQuote(m, { time, price: '150' }, now + 1000000, 4320000)).toThrow();
  expect(() => minerPoolQuote({ ...m, netuid: 1 }, { time, price: '150' }, now, 4320000)).toThrow();
});

const sql = testDatabase();
beforeAll(async () => {
  await initializeTestDatabase(sql);
  await sql.unsafe(await Bun.file(new URL('../schema/105-rewards.sql', import.meta.url)).text());
  // Use the same column types and settlement ordering as the shared API database.
  await sql.unsafe(`
    DROP TRIGGER IF EXISTS subnet_job_settlement ON jobs;
    DROP TABLE IF EXISTS subnet_funding_events, subnet_funding_uses, subnet_funding_lots CASCADE;
    DROP FUNCTION IF EXISTS subnet_track_deposit() CASCADE;
    DROP FUNCTION IF EXISTS subnet_track_settlement() CASCADE;
    DROP VIEW IF EXISTS subnet_collected_deposits;
    DROP TABLE IF EXISTS paypal_orders,bittensor_payments,deposits,users CASCADE;
    CREATE TABLE users(id text PRIMARY KEY,credit_balance_microusd bigint,spent_microusd bigint);
    CREATE TABLE deposits(id text PRIMARY KEY,user_id text,amount_cents bigint,currency text,status text,completed_at text,reversed_cents bigint default 0);
    CREATE TABLE paypal_orders(deposit_id text PRIMARY KEY,capture_id text,charge_cents bigint);
    CREATE TABLE bittensor_payments(id text PRIMARY KEY,user_id text,status text,finalized_block text,tx_hash text,cents bigint);
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS provider_earnings_usd numeric DEFAULT 0;
    TRUNCATE subnet_reward_quotes,subnet_capacity_rounds,subnet_reward_accounts;
    INSERT INTO users VALUES ('buyer',10000000,2000000);
    INSERT INTO deposits VALUES('first','buyer',1000,'usd','paid','2026-11-01T00:00:00Z',0);
    INSERT INTO paypal_orders VALUES('first','capture',800);
  `);
  await sql.unsafe(await Bun.file(new URL('../../deploy/reward-funding.sql', import.meta.url)).text());
});
afterAll(async () => {
  await sql.unsafe(
    'DROP TRIGGER IF EXISTS subnet_job_settlement ON jobs; DROP TRIGGER IF EXISTS subnet_deposit_receipt ON deposits',
  );
  await sql.close();
});
test('mixed credit, external receipt, refund, coverage, burn and duplicate closes through the real database', async () => {
  const ms = 4320000,
    epoch = Math.floor(Date.now() / ms);
  const e = new Epochs(sql, '42'.repeat(32), 132, 360, 'owner', () => (epoch + 1) * ms, Infinity, 300, {
    from: epoch,
    shadow: false,
  });
  await sql`INSERT INTO api_keys VALUES ('key','buyer')`;
  await sql`INSERT INTO jobs(id,api_key_id,status) VALUES ('req','key','claimed')`;
  await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd) VALUES('req','miner','m',${epoch},0)`;
  for (const k of ['miner', 'peer'])
    for (let n = 0; n < 13; n++)
      await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok) VALUES(${k},${epoch},'liveness',true)`;
  await sql`UPDATE jobs SET status='completed',charged_cost_usd=9 WHERE id='req'`;
  await sql`UPDATE jobs SET status='completed' WHERE id='req'`;
  const [r] = await sql`SELECT sum(delta)::text n FROM subnet_funding_events`;
  expect(r.n).toBe('6400000'); // $8 remaining face at 80% cash backing.
  const first = new Epochs(sql, '42'.repeat(32), 132, 360, 'owner', () => epoch*ms, 1, 300, {from:epoch-1,shadow:false});
  const waiting = JSON.parse((await first.close(epoch-1)).payload);
  expect(waiting.scoring).toBe('work_v2');
  expect(waiting.reward_preview.unavailable).toBe('reward_pool_quote_unavailable');
  await expect(rewardSettlement(sql, epoch, ms, 'owner', {}, false)).rejects.toThrow('quote_unavailable');
  for (const n of [epoch, epoch + 3])
    await sql`INSERT INTO subnet_reward_quotes VALUES(${n},100000000,${new Date(n * ms - 10000)},100,20)`;
  await expect(rewardSettlement(sql, epoch, ms, 'owner', {}, false)).rejects.toThrow('coverage_unavailable');
  for (const n of [epoch - 1, epoch + 2])
    for (const quarter of [0, 1])
      await storeCapacityWindow(
        sql,
        {
          started: n * ms + (ms / 4) * quarter + 1000,
          eligible: 2,
          attempted: 2,
          usable: true,
          rates: { miner: 1, peer: 2 },
        },
        ms,
      );
  await sql`UPDATE subnet_checks SET detail='miner_version=0.2.2' WHERE hotkey='miner' AND epoch=${epoch}`;
  e.versionPolicy = {from:epoch,verifyBurn:async()=>123};
  const closed = await Promise.all([e.close(epoch), e.close(epoch)]);
  expect(closed[0]).toEqual(closed[1]);
  const p = JSON.parse(closed[0].payload);
  expect(p.scoring).toBe('capacity_v3');
  expect(p.rewards).toMatchObject({
    usage_micro_usd: 2240000,
    capacity_micro_usd: 62500000,
    burn_micro_usd: 35260000,
    version_withheld_micro_usd:14740000,
  });
  expect(p.weights.find((w: any) => w.hotkey === 'miner').weight).toBeCloseTo(0.1474);
  await sql`UPDATE deposits SET status='refunded',reversed_cents=800 WHERE id='first'`;
  await sql`UPDATE deposits SET status='refunded' WHERE id='first'`;
  const [f] = await sql`SELECT sum(delta)::text n,count(*)::int c FROM subnet_funding_events`;
  expect(f).toMatchObject({ n: '0', c: 2 });
  // Simulate reversal after the first immutable signature.
  await sql`UPDATE subnet_funding_events SET occurred_at=${new Date((epoch + 1) * ms + 5000)} WHERE delta<0`;
  for (const k of ['miner', 'peer'])
    for (let n = 0; n < 13; n++)
      await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok) VALUES(${k},${epoch + 3},'liveness',true)`;
  const missed = new Epochs(sql, '42'.repeat(32), 132, 360, 'owner', () => (epoch + 2) * ms, Infinity, 300, {
    from: epoch,
    shadow: false,
  });
  expect((await missed.latest(0)).epoch).toBe(epoch);
  const next = new Epochs(sql, '42'.repeat(32), 132, 360, 'owner', () => (epoch + 4) * ms, Infinity, 300, {
    from: epoch,
    shadow: false,
  });
  const resumed = await next.latest(0);
  expect(resumed.epoch).toBe(epoch + 3);
  expect(JSON.parse(resumed.payload).rewards.recovered_micro_usd).toBe(2240000);
  expect(await sql`SELECT epoch FROM subnet_epochs WHERE epoch IN (${epoch + 1},${epoch + 2})`).toHaveLength(
    0,
  );
  // A broken preview query leaves the legacy signature and transaction usable.
  await sql`ALTER TABLE subnet_reward_quotes RENAME TO test_missing_reward_quotes`;
  try {
    const shadow = new Epochs(
      sql,
      '42'.repeat(32),
      132,
      360,
      'owner',
      () => (epoch + 5) * ms,
      Infinity,
      300,
      { from: Infinity, shadow: true },
    );
    const preview = JSON.parse((await shadow.close(epoch + 4)).payload);
    expect(preview.scoring).toBe('legacy');
    expect(preview.reward_preview).toEqual({ unavailable: 'reward_preview_unavailable' });
  } finally {
    await sql`ALTER TABLE test_missing_reward_quotes RENAME TO subnet_reward_quotes`;
  }
});

test('only finalized chain deposits back the paying account across API keys and completed jobs', async () => {
  const stamp = new Date().toISOString();
  await sql`INSERT INTO users VALUES('wallet-test',25000000,0),('another-account',20000000,0)`;
  await sql`INSERT INTO api_keys VALUES('cli-key','wallet-test'),('dash-key','wallet-test'),('stranger','another-account')`;
  await sql.begin(async (tx) => {
    for (const [id, cents] of [
      ['chain', 500],
      ['manual', 1500],
      ['unfinalized', 500],
    ] as const) {
      if (id !== 'manual')
        await tx`INSERT INTO bittensor_payments VALUES(${id},'wallet-test','paid',${id === 'chain' ? 'block' : null},'hash',${cents})`;
      await tx`INSERT INTO deposits VALUES(${id},'wallet-test',${cents},'usd','paid',${stamp},0)`;
    }
  });
  for (const [id, key, amount] of [
    ['other', 'stranger', 7],
    ['off-subnet', 'cli-key', 3],
    ['eligible', 'dash-key', 5],
  ] as const) {
    await sql`INSERT INTO jobs(id,api_key_id,status) VALUES(${id},${key},'claimed')`;
    await sql`UPDATE jobs SET status='completed',charged_cost_usd=${amount} WHERE id=${id}`;
  }
  const events =
    await sql`SELECT job_id,delta::text amount FROM subnet_funding_events WHERE job_id IN ('other','off-subnet','eligible') ORDER BY job_id`;
  expect(Array.from(events)).toEqual([
    { job_id: 'eligible', amount: '2000000' },
    { job_id: 'off-subnet', amount: '3000000' },
  ]);
});
