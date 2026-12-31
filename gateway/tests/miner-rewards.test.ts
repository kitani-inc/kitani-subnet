import { runMigration } from '../src/lib/database';
import { hardwareKey } from '../src/load-test';
import { capacityIdentitySamples } from '../src/reward-identity';
import { countVersionSamples } from '../src/version-weights';
import {planRoster,ROSTER_TARGETS} from '../src/paid-roster';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { allocateRewards, minerPoolQuote, rewardMode, rewardSettlement, storeCapacityWindow } from '../src/miner-rewards';
import { Epochs } from '../src/scoring';
import { initializeTestDatabase, testDatabase } from './db';
import { planRosterV2, sizeTargets } from '../src/emissions-v2';
import { PaidRostersV2, personMap, rosterCandidatesV2, sameClassSince, classKey } from '../src/roster-v2';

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
  await runMigration(sql, await Bun.file(new URL('../schema/105-rewards.sql', import.meta.url)).text());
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
  await runMigration(sql, await Bun.file(new URL('../../deploy/reward-funding.sql', import.meta.url)).text());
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

test('a missing quote during the transition cannot sign usage-only work_v2 weights', async () => {
  const epoch = 900000, ms = 360 * 12000;
  const mode = rewardMode('active', String(epoch - 1), String(epoch));
  const epochs = new Epochs(sql, '42'.repeat(32), 132, 360, 'owner', () => (epoch + 1) * ms, Infinity, 300, mode);
  await expect(epochs.close(epoch)).rejects.toThrow('reward_pool_quote_unavailable');
  expect(await sql`SELECT epoch FROM subnet_epochs WHERE epoch=${epoch}`).toHaveLength(0);
  expect(() => rewardMode('shadow', undefined, String(epoch))).toThrow();
  expect(() => rewardMode('active', String(epoch), String(epoch - 1))).toThrow();
});

test('first transition close with no joint GPU samples pays readiness, caps usage and persists a single signed ledger', async () => {
  const epoch = 910001, ms = 4320000;
  const e = new Epochs(sql, '42'.repeat(32), 132, 360, 'burn', () => (epoch + 1) * ms, 1, 300,
    { from: epoch - 1, transitionFrom: epoch, shadow: false });
  const ownerA = '5' + 'a'.repeat(47), ownerB = '5' + 'b'.repeat(47);
  for (const [miner, owner, time] of [['a1', ownerA, '500'], ['a2', ownerA, '1000'], ['b1', ownerB, '10000']]) {
    await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail)
      SELECT ${miner},${epoch},'liveness',true,${'miner_version=0.2.5;readiness_v1=' + owner + ',' + time} FROM generate_series(1,13)`;
  }
  await sql`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(epoch * ms - 12000)},100,20)`;
  // Cash in a different epoch, without GPU evidence, still has an absolute revenue ceiling.
  await sql`INSERT INTO users VALUES('trans-buyer',100000000,0)`;
  await sql`INSERT INTO api_keys VALUES('trans-key','trans-buyer')`;
  await sql`INSERT INTO jobs(id,api_key_id,status) VALUES('trans-job','trans-key','claimed')`;
  await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd) VALUES('trans-job','a1','model',${epoch},0)`;
  await sql`UPDATE jobs SET status='completed',charged_cost_usd=10 WHERE id='trans-job'`;
  await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at)
    VALUES('trans-job',10000000,${new Date(epoch * ms + 1000)},${new Date(epoch * ms + 1000)})`;
  await expect(e.close(epoch)).rejects.toThrow('burn_destination_unverified');
  expect(await sql`SELECT epoch FROM subnet_reward_accounts WHERE epoch=${epoch}`).toHaveLength(0);
  e.verifyRewardBurn = async () => 100;
  const [first, second] = await Promise.all([e.close(epoch), e.close(epoch)]);
  expect(first).toEqual(second);
  const result=JSON.parse(first.payload);
  expect(result.scoring).toBe('capacity_v3');
  expect(result.rewards).toMatchObject({allocation_basis:'readiness_to_measured_v1',readiness_groups:2,
    measured_fraction_of_capacity:0,capacity_micro_usd:56250000,usage_micro_usd:7000000,burn_micro_usd:36750000});
  expect(result.weights.find((w:any)=>w.hotkey==='a1').weight).toBeCloseTo(0.2575);
  expect(result.weights.find((w:any)=>w.hotkey==='a2').weight).toBeCloseTo(0.1875);
  expect(await sql`SELECT epoch FROM subnet_reward_accounts WHERE epoch=${epoch}`).toHaveLength(3);
});

test('partial rounds survive the database round trip, unmarked raw partials never earn', async () => {
  const epoch = 920001, ms = 4320000, from = epoch - 200;
  await sql`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(epoch * ms - 12000)},100,20)`;
  for (let slot = 0; slot < 3; slot++) {
    await storeCapacityWindow(sql, { started:(epoch-1)*ms+slot*ms/4+100, eligible:8,attempted:4,
      usable:false, partialVerified:slot<2, rates:slot<2 ? {a:1,b:3} : {a:10,b:1} }, ms);
  }
  const payout = await rewardSettlement(sql, epoch, ms, 'owner', {a:{uptime:1,gated:false},b:{uptime:1,gated:false}}, false,
    new Map(), {from, checks:['a','b'].map(key => ({hotkey:key,kind:'liveness',ok:true,
      detail:'miner_version=0.2.5;readiness_v1=5'+key.repeat(47)+',500'}))});
  expect(payout.summary).toMatchObject({measured_miners:2,measured_windows:2,capacity_windows:0,measured_fraction_of_capacity:1});
  expect(payout.weights.find(x=>x.hotkey==='a')?.weight).toBeCloseTo(0.1875);
  expect(payout.weights.find(x=>x.hotkey==='b')?.weight).toBeCloseTo(0.5625);
});

test('capped full and partial windows retain the lower bound and pay peers after storage', async () => {
  const epoch = 920002, ms = 4320000;
  await sql`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(epoch * ms - 12000)},100,20)`;
  for (let quarter = 0; quarter < 3; quarter++) {
    const full = quarter < 2;
    await storeCapacityWindow(sql, {started:(epoch-1)*ms+quarter*ms/4+100, eligible:full ? 2 : 6,attempted:2,
      usable:full, partialVerified:!full, cappedHotkeys:['fast'], rates:{fast:128/3, peer:64/3}},ms);
  }
  const rows = await sql`SELECT rates FROM subnet_capacity_rounds WHERE slot>=${(epoch-1)*4} AND slot<${epoch*4} ORDER BY slot`;
  expect(rows.map((r: any) => [r.rates.format,r.rates.capped_hotkeys])).toEqual([
    ['joint-full-v1',['fast']], ['joint-full-v1',['fast']], ['joint-partial-v1',['fast']]
  ]);
  const stats = {fast:{uptime:1,gated:false},peer:{uptime:1,gated:false}};
  const checks = Object.keys(stats).map((hotkey,i) => ({hotkey,kind:'liveness',ok:true,
    detail:'miner_version=0.2.5;readiness_v1=5'+(i?'b':'a').repeat(47)+',100'}));
  const mixed = await rewardSettlement(sql, epoch, ms, 'owner', stats, false, new Map(), {from:epoch-200, checks});
  const fullOnly = await rewardSettlement(sql, epoch, ms, 'owner', stats, false);
  expect(mixed.summary.measured_windows).toBe(3);
  for (const result of [mixed,fullOnly]) {
    expect(result.weights.find(w=>w.hotkey==='fast')?.weight).toBeCloseTo(0.5,6);
    expect(result.weights.find(w=>w.hotkey==='peer')?.weight).toBeCloseTo(0.25,6);
  }
});

test('matched serving policy activates at its earning epoch, preserves GPU rows and signs the measured split once',async()=>{
  const epoch=930004, ms=4320000;
  const clock=()=>(epoch+1)*ms;
  const e=new Epochs(sql,'42'.repeat(32),132,360,'burn',clock,1,300,
    {from:epoch-4,transitionFrom:epoch-3,fairFrom:epoch,shadow:false});
  e.verifyRewardBurn=async()=>123;
  const keys=['known-a','known-b'];
  await sql`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(epoch*ms-1000)},100,20)`;
  for(const key of keys)
    await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail) SELECT ${key},${epoch},'liveness',true,
      ${'miner_version=0.2.5;readiness_v1='+'5'+'a'.repeat(47)+',300'} FROM generate_series(1,13)`;
  for(const slot of [epoch*4-6,epoch*4-2]) {
    const rates={'known-a':90,'known-b':30};
    await storeCapacityWindow(sql,{started:slot*ms/4,eligible:2,attempted:2,usable:true,rates:{'known-a':2,'known-b':2}},ms,
      {observedSlot:slot-1,model:'qwen/test',checked:true,complete:true,waves:[{budget:4,rates},{budget:8,rates}]});
  }
  const [a,b]=await Promise.all([e.close(epoch),e.close(epoch)]);
  expect(a.signature).toEqual(b.signature);
  const signed=JSON.parse(a.payload);
  expect(signed.rewards).toMatchObject({fair_status:'active',allocation_basis:'matched_serving_v1',fair_covered:2,fair_eligible:2});
  expect(signed.weights.find((w:{hotkey:string})=>w.hotkey==='known-a').weight).toBe(.5625);
  expect(signed.weights.find((w:{hotkey:string})=>w.hotkey==='known-b').weight).toBe(.1875);
  expect(signed.rewards.burn_micro_usd).toBe(25000000);
});

for (const link of ['hotkey', 'coldkey'] as const) test(`capacity_v3 excludes ${link}-linked jobs settled after their serving epoch`, async () => {
  const epoch = link === 'hotkey' ? 940001 : 940002, ms = 4320000;
  const hot = '5' + (link === 'hotkey' ? 'A' : 'B').repeat(47), cold = '5' + 'C'.repeat(47);
  const key = `delayed-${link}`, buyer = key, delayed = key+'-old', current = key+'-new', honest = key+'-honest';
  await sql`INSERT INTO api_keys VALUES (${key},${buyer}),(${key+'-other'},'unrelated')`;
  await sql`INSERT INTO subnet_customer_wallets VALUES (${buyer},${link === 'hotkey' ? hot : cold})`;
  for (const [job, apiKey, servedEpoch, usd] of [[delayed,key,epoch-1,10],[current,key,epoch,2],[honest,key+'-other',epoch-1,4]] as const) {
    await sql`INSERT INTO jobs(id,api_key_id,status,charged_cost_usd) VALUES (${job},${apiKey},'completed',${usd})`;
    await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd) VALUES (${job},${hot},'test',${servedEpoch},${usd})`;
    await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at)
      VALUES (${job},${usd*1000000},${new Date(epoch*ms+1000)},${new Date(epoch*ms+1000)})`;
  }
  await sql`INSERT INTO subnet_reward_quotes VALUES (${epoch},100000000,${new Date(epoch*ms-1000)},100,20)`;
  for (const n of [epoch-1,epoch])
    await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail) SELECT ${hot},${n},'liveness',true,
      ${'miner_version=0.2.5;readiness_v1='+cold+',100'} FROM generate_series(1,13)`;
  for (let i=0;i<2;i++) await storeCapacityWindow(sql,{started:(epoch-1)*ms+i*ms/4+100,
    eligible:1,attempted:1,usable:true,rates:{[hot]:1}},ms);
  const e = new Epochs(sql,'42'.repeat(32),132,360,'owner',()=>(epoch+1)*ms,Infinity,300,{from:epoch,shadow:false});
  const signed = await e.close(epoch), p = JSON.parse(signed.payload);
  expect(p.scoring).toBe('capacity_v3');
  expect(p.self_traffic).toEqual({excluded_jobs:2,excluded_usd:12});
  expect(p.rewards.usage_micro_usd).toBe(2800000); // Only the unrelated customer's $4.
  expect(await e.close(epoch)).toEqual(signed); // Existing signatures stay immutable.
  const [account] = await sql`SELECT gross_cash::text,usage_value::text FROM subnet_reward_accounts WHERE epoch=${epoch} AND hotkey=${hot}`;
  expect(account).toEqual({gross_cash:'4000000',usage_value:'2800000'});
  // Linking a payer later must not forgive a reversal of an earlier credited reward.
  await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at)
    VALUES (${honest},-1000000,${new Date((epoch-2)*ms+1000)},${new Date(epoch*ms+2000)})`;
  await sql`INSERT INTO subnet_reward_accounts VALUES (${epoch-2},${hot},1000000,700000,0)`;
  // A same-epoch refund of excluded self-traffic must not produce a negative cash balance.
  await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at)
    VALUES (${current},-2000000,${new Date(epoch*ms+1000)},${new Date(epoch*ms+2000)})`;
  const refunded = await rewardSettlement(sql,epoch,ms,'owner',{[hot]:{uptime:1,gated:false}},false,new Map(),undefined,[delayed,current,honest]);
  expect(refunded.summary.usage_micro_usd).toBe(0);
  expect(refunded.summary.recovered_micro_usd).toBe(700000);
});

test('signed capacity_v3 epoch burns unverified capacity but settles the same cash-backed request', async () => {
  const epoch = 950001, ms = 4320000, hot = 'unsigned-miner', job = 'unsigned-funded-job';
  const at = new Date(epoch * ms + 1000);
  await sql`INSERT INTO subnet_capacity_identity_policy DEFAULT VALUES`;
  try {
    await sql`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(epoch*ms-1000)},100,20)`;
    await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail) SELECT ${hot},${epoch},'liveness',true,
      ${'miner_version=0.2.5;readiness_v1=5'+'c'.repeat(47)+',100'} FROM generate_series(1,13)`;
    for (const quarter of [0,1]) {
      await storeCapacityWindow(sql,{started:(epoch-1)*ms+quarter*ms/4+100,
        eligible:1,attempted:1,usable:true,rates:{[hot]:12}},ms);
    }
    await sql`INSERT INTO jobs(id,status,charged_cost_usd) VALUES(${job},'completed',4)`;
    await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd) VALUES(${job},${hot},'test',${epoch},4)`;
    await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at) VALUES(${job},4000000,${at},${at})`;
    const scorer = new Epochs(sql,'42'.repeat(32),132,360,'burn',()=>(epoch+1)*ms,1,300,{from:epoch,shadow:false});
    scorer.verifyRewardBurn = async () => 123;
    const result = JSON.parse((await scorer.close(epoch)).payload);
    expect(result.scoring).toBe('capacity_v3');
    expect(result.rewards).toMatchObject({capacity_micro_usd:0, identity_withheld_micro_usd:75000000, usage_micro_usd:2800000, burn_micro_usd:97200000});
    expect(result.weights).toEqual([{hotkey:'burn',weight:0.972},{hotkey:hot,weight:0.028}]);
  } finally { await sql`TRUNCATE subnet_capacity_identity_policy`; }
});

test('paid roster settlement preserves old payouts while unfilled, then pays assigned positions prospectively',async()=>{
  const epoch=960001,ms=4320000;
  const owner='5'+'a'.repeat(47),other='5'+'b'.repeat(47);
  const checks=[{hotkey:'outside',kind:'liveness',ok:true,detail:'miner_version=0.2.5;readiness_v1='+owner+',100'}];
  const stats:Record<string,{uptime:number;gated:boolean}>={outside:{uptime:1,gated:false}};
  for(const n of [epoch,epoch+1])await sql`INSERT INTO subnet_reward_quotes VALUES(${n},98000000,${new Date(n*ms-1000)},100,20)`;
  const empty=planRoster(epoch,[]);
  await sql`INSERT INTO subnet_paid_rosters(epoch,published_at,plan) VALUES(${epoch},${new Date(epoch*ms-10000)},${JSON.stringify(empty)}::text::jsonb)`;
  const previous=await rewardSettlement(sql,epoch,ms,'burn',stats,false,new Map(),{from:epoch,checks});
  const waiting=await rewardSettlement(sql,epoch,ms,'burn',stats,false,new Map(),{from:epoch,checks},[],undefined,epoch);
  expect(waiting.weights).toEqual(previous.weights);
  expect(waiting.summary.paid_roster_status).toBe('waiting_for_coverage');
  expect(waiting.summary.allocation_basis).toBe('readiness_to_measured_v1');
  const plan=planRoster(epoch+1,ROSTER_TARGETS.flatMap((t,j)=>Array.from({length:t.primary+t.reserve},(_,i)=>({
    hotkey:`r-${j}-${i}`,owner:i%2?owner:other,model:t.model,gpus:Array.from({length:t.gpuUnits},(_,g)=>`gpu-${j}-${i}-${g}`),
    observedSlots:t.slots,requests:100,success:1,p95Seconds:10,
  }))));
  await sql`INSERT INTO subnet_paid_rosters(epoch,published_at,plan) VALUES(${epoch+1},${new Date((epoch+1)*ms-10000)},${JSON.stringify(plan)}::text::jsonb)`;
  for(const m of plan.members){stats[m.hotkey]={uptime:1,gated:false};checks.push({hotkey:m.hotkey,kind:'liveness',ok:true,detail:'miner_version=0.2.5;readiness_v1='+m.owner+',100'});}
  const active=await rewardSettlement(sql,epoch+1,ms,'burn',stats,false,new Map(),{from:epoch,checks},[],undefined,epoch);
  expect(active.summary).toMatchObject({allocation_basis:'paid_positions_v1',paid_roster_status:'active',capacity_micro_usd:73500000,burn_micro_usd:24500000});
  expect(active.weights.some(w=>w.hotkey==='outside')).toBe(false);
  const qwen=plan.members.find(m=>m.units===1)!,glm=plan.members.find(m=>m.units===4)!;
  expect(active.weights.find(w=>w.hotkey===qwen.hotkey)!.weight).toBeCloseTo(1.5/98);
  expect(active.weights.find(w=>w.hotkey===glm.hotkey)!.weight).toBeCloseTo(6/98);
  const stamped = checks.map(c => ({...c, capacity_identity_eligible: true}));
  const roll = await rewardSettlement(sql, epoch+1, ms, 'burn', stats, false, countVersionSamples(stamped),
    {from:epoch,checks:stamped}, [], capacityIdentitySamples(stamped), epoch, undefined, epoch);
  expect(roll.summary).toMatchObject({capacity_rollover_basis:'paid_positions',capacity_rollover_micro_usd:24500000,
    capacity_rollover_eligible:plan.members.length,burn_micro_usd:0});
  expect(roll.weights.some(w=>w.hotkey==='outside')).toBe(false);
  // Epoch identity is mandatory: never infer yesterday's assignments from today's plan.
  await sql`DELETE FROM subnet_paid_rosters WHERE epoch=${epoch+1}`;
  const missed=await rewardSettlement(sql,epoch+1,ms,'burn',stats,false,new Map(),{from:epoch,checks},[],undefined,epoch);
  expect(missed.summary.paid_roster_status).toBe('no_announced_assignment');
});

test('identity reserve goes only to fully eligible capacity and never lifts the usage cap',()=>{
  const inputs=[{hotkey:'yes',capacity:10,cash:1000000n,debit:0n},{hotkey:'no',capacity:90,cash:10000000n,debit:0n}];
  const identity=new Map([['yes',{eligible:10,total:10}],['no',{eligible:0,total:10}]]);
  const old=allocateRewards(100000000n,inputs,'burn',new Map(),100,identity);
  const fixed=allocateRewards(100000000n,inputs,'burn',new Map(),100,identity,true);
  expect(old.identityWithheld).toBe(67500000n);expect(fixed.identityRedistributed).toBe(67500000n);
  expect(fixed.accounts.find(a=>a.hotkey==='yes')!.base).toBe(75000000n);
  expect(fixed.accounts.find(a=>a.hotkey==='no')!.base).toBe(0n);
  expect(fixed.accounts.map(a=>a.usage)).toEqual(old.accounts.map(a=>a.usage));
  expect(fixed.burned).toBe(old.burned-fixed.identityRedistributed);
  expect(fixed.weights.reduce((n,w)=>n+w.weight,0)).toBeCloseTo(1,12);
});
test('redistribution preserves unearned capacity, partial identity, version penalties and debt',()=>{
  const inputs=[{hotkey:'yes',capacity:10,cash:0n,debit:1000000n},{hotkey:'partial',capacity:10,cash:0n,debit:0n},
    {hotkey:'no',capacity:80,cash:0n,debit:0n}];
  const identity=new Map([['yes',{eligible:10,total:10}],['partial',{eligible:5,total:10}],['no',{eligible:0,total:10}]]);
  const versions=new Map([['yes',{current:0,outdated:10,unknown:0}]]);
  const fixed=allocateRewards(100000000n,inputs,'burn',versions,200,identity,true);
  expect(fixed.identityRedistributed).toBe(31875000n);
  expect(fixed.accounts.find(a=>a.hotkey==='partial')!.base).toBe(1875000n);
  expect(fixed.accounts.find(a=>a.hotkey==='yes')!.base).toBe(17812500n);
  expect(fixed.accounts.find(a=>a.hotkey==='yes')!.recovered).toBe(1000000n);
  expect(fixed.withheld).toBe(17812500n);
  const none=allocateRewards(100000000n,[inputs[2]],'burn',new Map(),100,identity,true);
  expect(none.identityRedistributed).toBe(0n);expect(none.burned).toBe(100000000n);
  expect(()=>allocateRewards(100n,inputs,'burn',new Map(),100,new Map([['yes',{eligible:1,total:0}]]),true)).toThrow();
});

test('identity reallocation starts at an explicit unsigned epoch and leaves earlier allocations unchanged',async()=>{
  const epoch=960003,ms=4320000;
  await sql`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(epoch*ms-1000)},100,20)`;
  const stats={eligible:{uptime:1,gated:false},unverified:{uptime:1,gated:false}};
  const checks=Object.keys(stats).map((hotkey,i)=>({hotkey,kind:'liveness',ok:true,detail:'miner_version=0.2.5;readiness_v1=5'+(i?'b':'a').repeat(47)+',100'}));
  const identity=new Map([['eligible',{eligible:1,total:1}],['unverified',{eligible:0,total:1}]]);
  const old=await rewardSettlement(sql,epoch,ms,'burn',stats,false,new Map(),{from:epoch,checks},[],identity);
  const before=await rewardSettlement(sql,epoch,ms,'burn',stats,false,new Map(),{from:epoch,checks},[],identity,undefined,epoch+1);
  expect(before).toEqual(old);
  const after=await rewardSettlement(sql,epoch,ms,'burn',stats,false,new Map(),{from:epoch,checks},[],identity,undefined,epoch);
  expect(after.summary.identity_redistributed_micro_usd).toBe(28125000);
  expect(after.summary.capacity_micro_usd).toBe(56250000);
  expect(after.summary.burn_micro_usd).toBe(43750000);
  expect(after.weights.some(w=>w.hotkey==='unverified')).toBe(false);
});

test('rollover apportions only the residual, conserves microdollars and preserves usage and refund accounting', () => {
  const inputs = ['b','a','c'].map(hotkey => ({hotkey, capacity:1, cash:0n, debit:0n}));
  const scores = new Map([['b',1],['a',1]]);
  // 99 units in base payouts, two tied verified miners, and 34 residual units.
  const distribute = (rows: typeof inputs, pool = 133n) =>
    allocateRewards(pool, rows, 'burn', new Map(), undefined, undefined, false, scores);
  expect(distribute(inputs).accounts.map(a=>a.base)).toEqual([50n,50n,33n]);
  // With an odd residual, the deterministic tie-break awards 'a' the last unit.
  const odd = distribute(inputs, 134n);
  expect(odd.accounts.map(a=>a.base)).toEqual([50n,51n,33n]);
  expect(distribute([...inputs].reverse(),134n).weights).toEqual(odd.weights);

  const revenue = [{...inputs[0], cash:10n, debit:150n}, inputs[1], inputs[2]];
  const old = allocateRewards(133n, revenue, 'burn');
  const fresh = distribute(revenue);
  expect(fresh.accounts.map(a=>a.usage)).toEqual(old.accounts.map(a=>a.usage));
  expect(fresh.accounts[0].usage).toBe(7n);
  expect(fresh.accounts[0].recovered + fresh.accounts[0].debt).toBe(150n);
  expect(fresh.burned).toBe(fresh.accounts[0].recovered);
  expect(fresh.accounts.reduce((s,a)=>s+a.base+a.usage-a.recovered,fresh.burned)).toBe(133n);
  expect(distribute([{...inputs[0],cash:100000n},inputs[1],inputs[2]]).accounts[0].usage).toBe(34n);
  expect(allocateRewards(133n, revenue, 'burn', new Map(), undefined, undefined, false, new Map()).weights).toEqual(old.weights);
});

test('only explicitly approved, current, ungated miners with repeated capacity evidence share leftover', async () => {
  const epoch = 980102, ms = 4320000;
  const keys = ['fast','slow','old','unknown','mixed','null-id','failed-id','mixed-id','readiness','one-round','gated','no-owner'];
  const stats = Object.fromEntries(keys.map(k=>[k,{uptime:1,gated:k==='gated'}]));
  const checks = keys.flatMap((hotkey,index)=>[0,1].map(n=>{
    const version = hotkey==='old'||(hotkey==='mixed'&&n===0) ? '0.2.4' : hotkey==='unknown' ? '?' : '0.2.5';
    const owner = hotkey==='no-owner' ? '-' : '5'+String.fromCharCode(97+index).repeat(47);
    return {hotkey,kind:'liveness',ok:true,detail:'miner_version='+version+';readiness_v1='+owner+',100',
      capacity_identity_eligible:hotkey==='null-id'?null:!(hotkey==='failed-id'||(hotkey==='mixed-id'&&n===1))};
  }));
  await sql`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(epoch*ms-1000)},100,20)`;
  for (let i=0;i<2;i++) {
    const participants = keys.filter(k=>k!=='readiness'&&(k!=='one-round'||i===0));
    const rates = Object.fromEntries(participants.map(k=>[k,k==='fast'?3:1]));
    await storeCapacityWindow(sql,{started:(epoch-1)*ms+i*ms/4+100,eligible:keys.length,
      attempted:participants.length,usable:true,rates},ms);
  }
  const settle=(rows:typeof checks, from?:number) => rewardSettlement(sql,epoch,ms,'burn',stats,false,countVersionSamples(rows),
    {from:epoch,checks:rows},[],capacityIdentitySamples(rows),undefined,epoch,from);
  const old = await settle(checks);
  expect(await settle(checks,epoch+1)).toEqual(old);
  const paid = await settle(checks,epoch);
  const residual = old.summary.burn_micro_usd;
  expect(residual).toBeGreaterThan(0);
  expect(paid.summary).toMatchObject({capacity_rollover_eligible:2,capacity_rollover_micro_usd:residual,
    capacity_rollover_status:'verified_capacity',burn_micro_usd:0,usage_micro_usd:old.summary.usage_micro_usd});
  const micro = (r:typeof old, key:string) => Math.round((r.weights.find(w=>w.hotkey===key)?.weight??0)*100000000);
  for (const key of keys.filter(k=>k!=='fast'&&k!=='slow')) expect(micro(paid,key)).toBe(micro(old,key));
  const fast = micro(paid,'fast')-micro(old,'fast'), slow = micro(paid,'slow')-micro(old,'slow');
  expect(fast+slow).toBe(residual);
  expect(Math.abs(fast-3*slow)).toBeLessThanOrEqual(3);
  const unavailable = checks.map(c=>({...c,capacity_identity_eligible:null}));
  const fallback = await settle(unavailable,epoch);
  expect(fallback.weights).toEqual((await settle(unavailable)).weights);
  expect(fallback.summary).toMatchObject({capacity_rollover_eligible:0,capacity_rollover_micro_usd:0,
    capacity_rollover_status:'no_eligible_capacity'});
});

test('matched serving capacity earns rollover without native GPU samples; readiness-only peers keep their base', async () => {
  const epoch = 980204, ms = 4320000;
  const checks = ['a','b','standby'].map((hotkey,i)=>({hotkey,kind:'liveness',ok:true,capacity_identity_eligible:true,
    detail:'miner_version=0.2.5;readiness_v1=5'+String.fromCharCode(97+i).repeat(47)+',100'}));
  await sql`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(epoch*ms-1000)},100,20)`;
  for (const slot of [epoch*4-2, epoch*4-1]) {
    const rates = {a:80,b:160};
    await storeCapacityWindow(sql,{started:slot*ms/4+100,eligible:3,attempted:0,usable:false,rates:{}},ms,
      {observedSlot:slot-1,model:'qwen/test',complete:true,checked:true,waves:[{budget:4,rates},{budget:8,rates}]});
  }
  for (const includeStandby of [false,true]) {
    const cohort = includeStandby ? checks : checks.slice(0,2);
    const stats = Object.fromEntries(cohort.map(c=>[c.hotkey,{uptime:1,gated:false}]));
    const settle=(from?:number) => rewardSettlement(sql,epoch,ms,'burn',stats,false,countVersionSamples(cohort),
      {from:epoch, fairFrom:epoch,checks:cohort},[],capacityIdentitySamples(cohort),undefined,undefined,from);
    const old = await settle(), next = await settle(epoch);
    expect(next.summary).toMatchObject({fair_status:includeStandby?'partial':'active',capacity_rollover_eligible:2,
      capacity_rollover_micro_usd:old.summary.burn_micro_usd,burn_micro_usd:0});
    const gain = (key:string) => Math.round(1e8*((next.weights.find(w=>w.hotkey===key)?.weight??0)-(old.weights.find(w=>w.hotkey===key)?.weight??0)));
    expect(Math.abs(gain('b')-2*gain('a'))).toBeLessThanOrEqual(3);
    expect(gain('standby')).toBe(0);
  }
});

test('v2 settlement: self-traffic earns $0, one customer counts at most 25%, pending credit vests or forfeits, leftover goes to the roster', async () => {
  const epoch = 990001, ms = 4320000, QWEN = 'qwen/qwen4-35b-a3b';
  const A = '5' + 'c'.repeat(47), B = '5' + 'd'.repeat(47);
  const targets = sizeTargets([], undefined, epoch, ms).map(t => t.model === QWEN && t.tier === 'open' ? {...t, primary: 2, reserve: 0} : {...t, primary: 0, reserve: 0});
  const cand = (hotkey: string, owner: string) => ({hotkey, owner, model: QWEN, gpus: ['gpu-' + hotkey], zdr: false, observedSlots: 4, provenSlots: 4, ceilingUnits: 1, requests: 200, success: 1,
    p95Seconds: 10, uptime7d: 1, sshPassRate: 1, gpuWorkRate: 1, ttftP95Ms: 1000, ttftMedianMs: 500, latencyBasis: 'us' as const});
  const plan = planRosterV2(epoch, targets, [cand('m1', A), cand('m2', B)], {now: epoch * ms - 2 * 86400000});
  await sql`INSERT INTO subnet_paid_rosters(epoch,published_at,plan) VALUES(${epoch},${new Date(epoch * ms - 86400000)},${JSON.stringify(plan)}::text::jsonb)`;
  // Both members proved 4 concurrent streams (1 unit) in a load test before the epoch.
  for (const h of ['m1', 'm2']) await sql`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
    VALUES(${h},${QWEN},${new Date(epoch * ms - 3600000)},true,4,1,1,4,'hw','pass','[]'::jsonb,'[]'::jsonb)`;
  for (const n of [epoch, epoch + 1]) await sql`INSERT INTO subnet_reward_quotes VALUES(${n},100000000,${new Date(n * ms - 1000)},100,20)`;
  // A single uncorroborated disagreement gated m2 in a past signed epoch.
  const signedPayload = JSON.stringify({stats: {m1: {uptime: 1, gated: false}, m2: {uptime: 1, gated: true}}});
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch - 1},${signedPayload},'x')`;
  const [failed] = await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,model,detail)
    VALUES('m2',${epoch - 1},'verifier',false,${QWEN},'disagreed_with_majority') RETURNING id`;
  const checks = [['m1', A], ['m2', B], ['t1', '5' + 'e'.repeat(47)], ['t2', '5' + 'f'.repeat(47)], ['t3', '5' + 'g'.repeat(47)]]
    .map(([hotkey, owner]) => ({hotkey, kind: 'liveness', ok: true, detail: 'miner_version=0.2.5;readiness_v1=' + owner + ',100'}));
  const stats = Object.fromEntries(checks.map(c => [c.hotkey, {uptime: 1, gated: false}]));
  // A whale ($40 on t1), three $10 customers on t2, and t3's own traffic ($50, linked wallet).
  const jobs: [string, string, string, number][] = [['v2-whale', 't1', 'whale', 40], ['v2-s1', 't2', 's1', 10], ['v2-s2', 't2', 's2', 10], ['v2-s3', 't2', 's3', 10], ['v2-self', 't3', 'selfie', 50]];
  for (const [job, hotkey, user, usd] of jobs) {
    await sql`INSERT INTO api_keys VALUES(${'key-' + job},${user}) ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO jobs(id,api_key_id,status,charged_cost_usd) VALUES(${job},${'key-' + job},'completed',${usd})`;
    await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd) VALUES(${job},${hotkey},${QWEN},${epoch},0)`;
    await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at) VALUES(${job},${usd * 1e6},${new Date(epoch * ms + 1000)},${new Date(epoch * ms + 1000)})`;
  }
  const settle = (n: number, st: typeof stats) => rewardSettlement(sql, n, ms, 'burn', st, true, countVersionSamples(checks), {from: epoch - 5, checks},
    ['v2-self'], undefined, undefined, undefined, undefined, epoch);
  const r = await settle(epoch, stats);
  const w = (h: string) => Math.round((r.weights.find(x => x.hotkey === h)?.weight ?? 0) * 100000000);
  expect(w('t3')).toBe(0);                                   // self-traffic earns nothing
  // Customer cap: the whale counts as $10 (25% of $40 counted). Due 7 + 21 = 28 > 25 budget: scaled down.
  expect(w('t1')).toBe(6250000);
  expect(w('t2')).toBe(18750000);
  expect(w('m2')).toBe(0);                                   // pending, not paid, not burned
  expect(w('m1')).toBe(39375000); // 37.5 + 10% of the remaining 18.75
  expect(r.summary).toMatchObject({allocation_basis: 'emissions_v2', capacity_pending_micro_usd: 37500000, capacity_vested_micro_usd: 37500000,
    leftover_burn_micro_usd: 18750000, leftover_to_roster_micro_usd: 1875000, leftover_recipients: 1, burn_micro_usd: 35625000,
    leftover_position_cap: 0.1, leftover_unallocated_micro_usd: 16875000, customer_cap: 10000000, paid_roster_epoch: epoch});
  expect([...await sql`SELECT hotkey,pending_micro_usd::int p FROM subnet_capacity_vesting WHERE epoch=${epoch}`]).toEqual([{hotkey: 'm2', p: 37500000}]);
  const [t1] = await sql`SELECT gross_cash::int g,usage_value::int u FROM subnet_reward_accounts WHERE epoch=${epoch} AND hotkey='t1'`;
  expect(t1).toEqual({g: 40000000, u: 6250000});             // refunds are priced at the fraction actually credited
  const preview = () => rewardSettlement(sql, epoch, ms, 'burn', stats, false, countVersionSamples(checks), {from: epoch - 5, checks},
    ['v2-self'], undefined, undefined, undefined, undefined, epoch);
  await sql`INSERT INTO subnet_verifier_reviews(check_id,reason,restore_vesting) VALUES(${failed.id},'No corroborating evidence',true)`;
  expect((await preview()).summary).toMatchObject({capacity_pending_micro_usd: 0});
  expect((await sql`SELECT payload,signature FROM subnet_epochs WHERE epoch=${epoch - 1}`)[0]).toEqual({payload: signedPayload, signature: 'x'});
  await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,model,detail) VALUES('m2',${epoch - 1},'verify',false,${QWEN},'spread_mismatch')`;
  expect((await preview()).summary).toMatchObject({capacity_pending_micro_usd: 37500000});
  // Next epoch, no new assignment: the published one carries forward. m2 has an outage and loses only its pending credit.
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${JSON.stringify({scoring: 'capacity_v3', stats})},'x')`;
  const next = await settle(epoch + 1, {...stats, m2: {uptime: .5, gated: false}});
  expect(next.summary).toMatchObject({paid_roster_epoch: epoch, capacity_forfeited_micro_usd: 37500000, burn_micro_usd: 59375000});
  // m1 receives its earned 37.5 plus 10% of the remaining 31.25. No other position has vested.
  expect(Math.round((next.weights.find(x => x.hotkey === 'm1')?.weight ?? 0) * 1e8)).toBe(40625000);
  const [row] = await sql`SELECT forfeited_micro_usd::int f,pending_micro_usd::int p FROM subnet_capacity_vesting WHERE epoch=${epoch + 1} AND hotkey='m2'`;
  expect(row).toEqual({f: 37500000, p: 18750000});           // this epoch's half-uptime credit starts a new pending balance
  await sql`DELETE FROM subnet_epochs WHERE epoch IN (${epoch - 1},${epoch})`;
  await sql`DELETE FROM subnet_paid_rosters WHERE epoch=${epoch}`;
});

test('v2 roster service: tiers from real evidence, US latency bar, publication 24 hours ahead, per-miner preview', async () => {
  const ms = 4320000, now = Date.now(), from = Math.floor(now / ms) + 21, QWEN = 'qwen/qwen4-35b-a3b';
  const hk = (c: string) => '5' + c.repeat(47);
  const A = hk('h'), B = hk('i'), C = hk('j'), keyA = hk('k'), keyB = hk('m'), keyC = hk('n');
  await sql.unsafe(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS created_at text, ADD COLUMN IF NOT EXISTS claimed_at text, ADD COLUMN IF NOT EXISTS completed_at text`);
  // A has KYC and a signed agreement, B has neither, and C has KYC only.
  await sql`INSERT INTO subnet_zdr_coldkeys(coldkey,status,verification_method,verification_source,verified_at) VALUES(${A},'verified','sumsub','sumsub:production',${new Date(now - 86400000)})`;
  await sql`INSERT INTO provider_sumsub_enrollments(coldkey,environment,status,applicant_id)
    VALUES(${A},'production','approved','applicant-1'),(${C},'production','approved','applicant-2')`;
  await sql`INSERT INTO subnet_verified_persons(coldkey,person) VALUES(${C},'applicant-1')`;
  const text = 'agreement';
  await sql`INSERT INTO provider_applications(id,hotkey,status,legal_name,entity,registration_number,address,email,hosting_provider,models,signer_name,signer_title,
    agreement_version,agreement_text,agreement_sha256,signed_at,signed_ip,hotkey_message,coldkey,coldkey_message,coldkey_signature)
    VALUES(gen_random_uuid(),${keyA},'approved','A','individual','','x','a@example.com','x','qwen','A','owner','v3',${text},encode(sha256(convert_to(${text},'UTF8')),'hex'),
    ${new Date(now - 86400000)},'127.0.0.1','m',${A},'m','sig')`;
  await sql`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${keyA},${A},true)`;
  let job = 0;
  for (const [hotkey, owner, gpu, ttft] of [[keyA, A, 'a', 900], [keyB, B, 'b', 1200], [keyC, C, 'c', 9000]] as const) {
    const uuid = 'GPU-' + gpu.repeat(8) + '-0000-0000-0000-000000000000';
    await sql`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,signed_at,signature,registered_at) VALUES(${hotkey},'h',22,'kitani',${new Date(now - 3 * 86400000)},'s',${new Date(now - 3 * 86400000)})`;
    await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,gpus,trigger,checked_at) VALUES(${hotkey},'active',true,${JSON.stringify([{uuid, class: 'rtx5090'}])}::text::jsonb,'schedule',${new Date(now - 3600000)})`;
    // A passing gateway load test on this hardware: 4 concurrent streams, one unit (RTX 5090 ceiling).
    await sql`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
      VALUES(${hotkey},${QWEN},${new Date(now - 7200000)},true,4,1,1,4,${hardwareKey(new Date(now - 3 * 86400000), [uuid])},'pass','[]'::jsonb,'[]'::jsonb)`;
    await sql`INSERT INTO subnet_gpu_claims(uuid,hotkey,last_seen) VALUES(${uuid},${hotkey},${new Date(now)})`;
    await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail,created_at) SELECT ${hotkey},1,'liveness',true,${'miner_version=0.2.5;readiness_v1=' + owner + ',100'},
      ${new Date(now)}::timestamptz - make_interval(secs => g*300) FROM generate_series(0,1999) g`;
    await sql`INSERT INTO api_keys VALUES(${'k-' + hotkey},${'buyer-' + hotkey}) ON CONFLICT DO NOTHING`;
    for (let i = 0; i < 120; i++, job++) {
      const id = 'r-' + job, start = now - 2 * 86400000 + i * 60000;
      await sql`INSERT INTO jobs(id,api_key_id,status,charged_cost_usd,created_at,completed_at) VALUES(${id},${'k-' + hotkey},'completed',1,
        ${new Date(start).toISOString()},${new Date(start + 90000).toISOString()})`;
      await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd,zdr,region,normalized_ttft_ms,created_at)
        VALUES(${id},${hotkey},${QWEN},1,0,${hotkey === keyA},'US',${ttft},${new Date(start)})`;
      await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at) VALUES(${id},1000000,${new Date(start)},${new Date(start)})`;
    }
  }
  await sql`INSERT INTO subnet_reward_quotes VALUES(${Math.floor(now / ms) + 1},100000000,${new Date(now)},100,20) ON CONFLICT DO NOTHING`;
  const live = [[keyA, A], [keyB, B], [keyC, C]].map(([hotkey, owner]) => ({hotkey, owner, models: [QWEN]}));
  const r = new PaidRostersV2(sql, from, ms, () => live, {livenessSeconds: 300, barMs: 6000}, () => now);
  r.persons = () => personMap(sql);
  // The public price must survive an empty or still-computing candidate preview.
  await r.refreshQuote();
  expect(r.economics()).toMatchObject({miner_pool_usd_per_day: 2000, stale: false, capacity_units: null});
  expect(r.view().preview).toBeNull();
  await r.refresh();
  const published = await sql`SELECT epoch FROM subnet_paid_rosters WHERE plan->>'policy'='demand-roster-v2' AND epoch>=${from - 100} AND epoch<${from + 100} ORDER BY epoch`;
  expect(published.map((x: any) => Number(x.epoch))).toEqual(Array.from({length: 20}, (_, i) => from + i));
  const view = r.view() as any;
  expect(view.preview_frozen).toBe(true);
  expect(view.publish_by).toBe(new Date(from * ms - 86400000).toISOString());
  const members = view.preview.members.filter((m: any) => m.model === QWEN);
  expect(members.find((m: any) => m.hotkey === keyA).tier).toBe('zdr');
  expect(members.find((m: any) => m.hotkey === keyB).tier).toBe('open');
  expect(members.some((m: any) => m.hotkey === keyC)).toBe(false);   // over the US p95 latency bar
  const demand = view.demand_7d.find((d: any) => d.model === QWEN && d.tier === 'zdr');
  // 120 requests lasting 90s and spaced 60s apart. Overlap lasts <1% of the week.
  expect(demand).toMatchObject({peak: 2, p99: 1});
  expect(r.lookup(keyA).evidence[0].progress.requests).toBe(120);
  const a = r.lookup(keyA).evidence[0] as any;
  expect(a).toMatchObject({qualified: true, assigned: {tier: 'zdr', role: 'primary'}, normalized_ttft_ms: {basis: 'us', p95: 900}});
  // The sample at now is in the open slot. Only the preceding 1,999 count.
  expect(a.uptime_7d).toBe(1999 / 2016);
  expect(a.tiers.map((t: any) => t.tier)).toEqual(['zdr', 'open']);
  expect(a.projected_v2.capacity_usd_day).toBeGreaterThan(0);
  const c = r.lookup(keyC).evidence[0] as any;
  expect(c.qualified).toBe(false);
  expect(c.qualification).toContain('above the 6000 ms bar');
  expect(r.lookup(keyB).status).toContain('Eligible for open positions');
  expect((r.brief(keyB) as any).assigned.tier).toBe('open');
  // Miner-pages interface: the v2 object, per-tier model rows and pool economics.
  expect(r.lookup(keyA).v2).toMatchObject({tier: 'zdr', kyc: 'verified', agreement: true, ssh_history_days: 0, vesting: {hours: 0, of: 72},
    position: {model: QWEN, role: 'primary', units: expect.any(Number), slots: expect.any(Number)}, rank: {model: QWEN, rank: 1, positions: 2}, challenge: null});
  expect(r.lookup(keyB).v2).toMatchObject({tier: 'open', kyc: 'none', agreement: false});
  // Load-test evidence is public: proven concurrency, units, class ceiling and the last test time.
  expect((r.lookup(keyA).v2 as any).load_test).toMatchObject({model: QWEN, proven_concurrency: 4, units: 1, ceiling_units: 1, last_test_at: expect.any(String)});
  expect((r.lookup(keyA).evidence[0] as any).load_test.proven_concurrency).toBe(4);
  expect(r.lookup(keyC).v2).toMatchObject({kyc: 'verified', agreement: false, rank: null, position: null});
  expect(r.lookup(keyA).v2!.projected_usd_per_day!.capacity).toBeGreaterThan(0);
  expect(view.models.find((m: any) => m.model === QWEN).tiers).toEqual({zdr: {positions: 2, filled: 1}, open: {positions: 2, filled: 1}});
  expect(r.economics()).toMatchObject({tao_usd: 100, miner_tao_per_day: 20, miner_pool_usd_per_day: 2000, alpha_usd: null,
    capacity_units: view.preview.totalUnits, usd_per_unit_day: Math.round(1500 / view.preview.totalUnits * 100) / 100});
  const start = view.activation as string;
  expect([view.earliest_start, r.economics()!.earliest_start, r.lookup(keyA).earliest_start]).toEqual([start, start, start]);
  expect(typeof r.economics()!.usage_revenue_usd_24h).toBe("number"); // other tests in this file fund jobs in the last 24 h
  // The verified-person mapping links both enrollment records to one person.
  const persons = await personMap(sql);
  expect(persons.get(A)).toBe(persons.get(C));
  expect(JSON.stringify(view)).not.toContain(A);                       // no coldkeys or GPU ids in the public view
  expect(JSON.stringify(view)).not.toContain('GPU-');
  const candidate = async () => (await rosterCandidatesV2(sql,live,now,new Map(),{livenessSeconds:300})).find(c=>c.hotkey===keyA);
  await sql`INSERT INTO subnet_roster_preferences VALUES (${B},${keyA},'open',now())`;
  expect((await candidate())?.openOnly).toBe(false);
  await sql`INSERT INTO subnet_roster_preferences VALUES (${A},${keyA},'open',now())`;
  expect(await candidate()).toMatchObject({zdr:true,openOnly:true,kyc:'verified'});
  await r.refresh();
  expect((r.view() as any).preview.members).toEqual(view.preview.members);
  await sql`DELETE FROM subnet_roster_preferences WHERE hotkey=${keyA}`;
  // Still verified for KYC, but no new ZDR position if the hotkey cannot take ZDR requests.
  await sql`UPDATE subnet_zdr_providers SET operator_blocked=true WHERE hotkey=${keyA}`;
  expect(await candidate()).toMatchObject({zdr:false,kyc:'verified'});
  await sql`UPDATE subnet_zdr_providers SET operator_blocked=false,enabled=false WHERE hotkey=${keyA}`;
  expect(await candidate()).toMatchObject({zdr:false,kyc:'verified'});
  await sql`DELETE FROM subnet_zdr_providers WHERE hotkey=${keyA}`;
  expect(await candidate()).toMatchObject({zdr:false,kyc:'verified'});
  await sql`DELETE FROM subnet_paid_rosters WHERE plan->>'policy'='demand-roster-v2'`;
});

test('v2 evidence carry-over: same GPU class keeps pre-move requests once the new load test matches the old level', () => {
  expect(classKey([{class: 'rtx5090'}, {class: 'h100'}])).toBe('h100,rtx5090');
  expect(classKey([{class: 'rtx5090'}, {}])).toBeNull();                 // an unknown class never carries evidence
  const r = (at: number, classes: string | null) => ({at, classes});
  expect(sameClassSince([r(1, 'h100'), r(2, 'rtx5090'), r(3, 'rtx5090')], 'rtx5090')).toBe(2);
  expect(sameClassSince([r(1, 'rtx5090'), r(2, 'h100')], 'rtx5090')).toBeUndefined();   // the hardware just before the move differed
  expect(sameClassSince([], 'rtx5090')).toBeUndefined();
});

test('v2 evidence carry-over from the database: same class, new test at or above the old level, fresh SSH', async () => {
  const now = Date.now(), H = 3600000, D = 24 * H, QWEN = 'qwen/qwen4-35b-a3b';
  await sql.unsafe(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS created_at text, ADD COLUMN IF NOT EXISTS claimed_at text, ADD COLUMN IF NOT EXISTS completed_at text;`);
  const hk = (c: string) => '5' + c.repeat(47);
  const oldReg = new Date(now - 5 * D), newReg = new Date(now - 20 * H);
  // [hotkey, class before the move, class after, proven on the new hardware (null: not yet tested)]
  const cases = [[hk('p'), 'rtx5090', 'rtx5090', 4], [hk('q'), 'rtx5090', 'rtx5090', 2], [hk('r'), 'rtxpro6000', 'rtx5090', 4], [hk('s'), 'rtx5090', 'rtx5090', null]] as const;
  let job = 0;
  for (const [n, [hotkey, before, after, proven]] of cases.entries()) {
    const gpu = (tag: string) => `GPU-${tag}${String(n).repeat(7)}-0000-0000-0000-000000000000`;
    const oldGpu = gpu('a'), newGpu = gpu('b');
    await sql`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,signed_at,signature,registered_at) VALUES(${hotkey},'h',22,'kitani',${newReg},'s',${newReg})`;
    for (const at of [now - 4 * D, now - 3 * D, now - 2 * D]) await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,gpus,trigger,checked_at)
      VALUES(${hotkey},'active',true,${JSON.stringify([{uuid: oldGpu, class: before}])}::text::jsonb,'schedule',${new Date(at)})`;
    await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,gpus,trigger,checked_at) VALUES(${hotkey},'active',true,${JSON.stringify([{uuid: newGpu, class: after}])}::text::jsonb,'changed',${new Date(now - H)})`;
    await sql`INSERT INTO subnet_gpu_claims(uuid,hotkey,last_seen) VALUES(${newGpu},${hotkey},${new Date(now)})`;
    // Proven 4 before the move; the new hardware's test (if any) is what decides.
    await sql`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
      VALUES(${hotkey},${QWEN},${new Date(now - 3 * D)},true,4,1,1,4,${hardwareKey(oldReg, [oldGpu])},'pass','[]'::jsonb,'[]'::jsonb)`;
    if (proven !== null) await sql`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
      VALUES(${hotkey},${QWEN},${new Date(now - 2 * H)},true,${proven},${proven / 4},1,4,${hardwareKey(newReg, [newGpu])},'pass','[]'::jsonb,'[]'::jsonb)`;
    await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail,created_at) VALUES(${hotkey},1,'liveness',true,'miner_version=0.2.5',${new Date(now - 60000)})`;
    await sql`INSERT INTO api_keys VALUES(${'kc-' + hotkey},${'buyer-c-' + hotkey}) ON CONFLICT DO NOTHING`;
    // 30 customer requests before the move (day 3) and 5 after it.
    for (const start of [...Array.from({length: 30}, (_, i) => now - 3 * D + i * 60000), ...Array.from({length: 5}, (_, i) => now - 12 * H + i * 60000)]) {
      const id = 'carry-' + job++;
      await sql`INSERT INTO jobs(id,api_key_id,status,charged_cost_usd,created_at,completed_at) VALUES(${id},${'kc-' + hotkey},'completed',1,${new Date(start).toISOString()},${new Date(start + 5000).toISOString()})`;
      await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd,zdr,region,normalized_ttft_ms,created_at) VALUES(${id},${hotkey},${QWEN},1,0,false,'US',800,${new Date(start)})`;
      await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at) VALUES(${id},1000000,${new Date(start)},${new Date(start)})`;
    }
  }
  // One noisy known-answer probe is insufficient to block a miner.
  await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,model,detail,created_at)
    VALUES(${cases[0][0]},1,'verifier',false,${QWEN},'known_answer_failed',${new Date(now-H)})`;
  const live = cases.map(([hotkey]) => ({hotkey, owner: hotkey.replace('5', '6'), models: [QWEN]}));
  const out = await rosterCandidatesV2(sql, live, now, new Map(), {livenessSeconds: 300, wallets: []});
  const by = new Map(out.map(c => [c.hotkey, c]));
  // Same class, new test matches the old level: all 35 requests count, from the start of the same-class run.
  expect(by.get(cases[0][0])).toMatchObject({requests: 35, evidenceCarried: true, evidenceSince: new Date(now - 4 * D).toISOString(), provenSlots: 4});
  // Same class but the new test proved less (2 < 4): only post-move evidence.
  expect(by.get(cases[1][0])).toMatchObject({requests: 5, evidenceCarried: false, evidenceSince: newReg.toISOString(), provenSlots: 2});
  // A different class resets, whatever the new test proves.
  expect(by.get(cases[2][0])).toMatchObject({requests: 5, evidenceCarried: false});
  // No test on the new hardware yet: nothing carries over, and the old level does not count.
  expect(by.get(cases[3][0])).toMatchObject({requests: 5, evidenceCarried: false, provenSlots: 0});
  // Only a superseded registration's connectivity failure clears after a fresh pass.
  await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail,created_at) VALUES
    (${cases[0][0]},1,'hardware',false,'hardware:ssh_failed',${new Date(now-21*H)}),
    (${cases[1][0]},1,'hardware',false,'hardware:ssh_failed',${newReg}),
    (${cases[2][0]},1,'hardware',false,'hardware:gpu_mismatch',${new Date(now-21*H)}),
    (${cases[3][0]},1,'hardware',false,'hardware:ssh_failed',${new Date(now-15*H)})`;
  const afterMove = await rosterCandidatesV2(sql,live,now,new Map(),{livenessSeconds:300,wallets:[]});
  expect(afterMove.map(c=>c.hotkey)).toEqual([cases[0][0]]);
  await sql`DELETE FROM subnet_checks WHERE epoch=1 AND kind='hardware' AND hotkey IN (${cases[1][0]},${cases[2][0]},${cases[3][0]})`;
  await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,model,detail,created_at)
    VALUES(${cases[0][0]},1,'verifier',false,${QWEN},'known_answer_failed',${new Date(now-H/2)}),
          (${cases[1][0]},1,'verifier',false,${QWEN},'verifier_lied',${new Date(now-H/2)})`;
  const progress = new Map<string,string>();
  const eligible = await rosterCandidatesV2(sql,live,now,progress,{livenessSeconds:300,wallets:[]});
  expect(eligible.some(c=>c.hotkey===cases[0][0] || c.hotkey===cases[1][0])).toBe(false);
  expect(progress.get(cases[0][0])).toContain('failed verification');
  expect(progress.get(cases[1][0])).toContain('failed verification');

  const hotkey = cases[2][0];
  const [disagreement] = await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,model,detail,created_at)
    VALUES(${hotkey},1,'verifier',false,${QWEN},'disagreed_with_majority',${new Date(now-H/2)}) RETURNING id`;
  const candidates = () => rosterCandidatesV2(sql, live, now, new Map(), {livenessSeconds:300,wallets:[]});
  const epochs = new Epochs(sql, '22'.repeat(32), 132, 360, 'burn', () => now);
  expect((await candidates()).some(c => c.hotkey === hotkey)).toBe(false);
  expect(await epochs.eligible(hotkey, 0)).toBe(false);
  await sql`INSERT INTO subnet_verifier_reviews(check_id,reason) VALUES(${disagreement.id},'No corroborating evidence')`;
  expect((await candidates()).some(c => c.hotkey === hotkey)).toBe(true);
  expect(await epochs.eligible(hotkey, 0)).toBe(true);
  expect((await sql`SELECT ok FROM subnet_checks WHERE id=${disagreement.id}`)[0].ok).toBe(false);
});

test('GPU work rank ignores known busy misses with bounded evidence and unchanged historical rows',async()=>{
  const {gpuWorkRate}=await import('../src/roster-v2');
  const now=Date.UTC(2040,0,1), ms=4320000;
  const add=async(i:number,busy:boolean,hit:boolean)=>storeCapacityWindow(sql,{
    started:now-i*ms/4,eligible:4,attempted:3,usable:true,
    rates:hit?{a:1,b:2,c:3}:{b:2,c:3,d:4},busyHotkeys:busy?['a']:undefined,
  },ms);
  await add(0,false,true);
  await add(1,true,false);
  expect(await gpuWorkRate(sql,'a',now)).toBe(1/2);
  for(let i=2;i<25;i++) await add(i,false,false);
  expect(await gpuWorkRate(sql,'a',now)).toBe(1/24);
  for(let i=25;i<100;i++) await add(i,true,false);
  expect(await gpuWorkRate(sql,'a',now)).toBe(1/25);
  expect(await gpuWorkRate(sql,'b',now)).toBe(1);
  expect(await gpuWorkRate(sql,'d',now)).toBe(.99);
});

test('unpaid busy skips are capped after paid skips and never remove hits or unmarked misses',async()=>{
  const {gpuWorkRate}=await import('../src/roster-v2');
  const now=Date.UTC(2045,0,1), ms=4320000;
  for(let i=0;i<100;i++) {
    await storeCapacityWindow(sql,{
      started:now-i*ms/4,eligible:5,attempted:4,usable:true,
      rates:i<70?{a:1,b:1,c:1,d:1,e:1}:{},
      busyHotkeys:i>=99?['c','d']:undefined,
      unpaidBusyHotkeys:i>=90?['a','c',...(i===99?['d']:[])]:i<70?['e']:undefined,
    },ms);
  }
  expect(await gpuWorkRate(sql,'a',now)).toBe(70/98);
  expect(await gpuWorkRate(sql,'b',now)).toBe(.7);
  expect(await gpuWorkRate(sql,'c',now)).toBe(70/98);
  expect(await gpuWorkRate(sql,'d',now)).toBe(70/99);
  expect(await gpuWorkRate(sql,'e',now)).toBe(.7);
});

test('two missed quote windows recover in order with original provenance and a validator poll interval',async()=>{
  const ms=4320000, base=1200000;
  const pinned=new Date(base*ms-1000);
  const targets=sizeTargets([],undefined,base,ms);
  const plan=planRosterV2(base,targets,[],{now:base*ms-2*86400000});
  await sql`INSERT INTO subnet_paid_rosters(epoch,published_at,plan) VALUES(${base},${new Date(base*ms-86400000)},${JSON.stringify(plan)}::text::jsonb)`;
  await sql`INSERT INTO subnet_reward_quotes VALUES(${base},100000000,${pinned},100,20)`;
  const s=new Epochs(sql,'42'.repeat(32),132,360,'burn',()=>(base+4)*ms,1,300,
    {from:base,shadow:false,transitionFrom:base,v2From:base});
  s.verifyRewardBurn=async()=>1234;
  await s.close(base);
  const {settlementQuote}=await import('../src/miner-rewards');
  expect(await settlementQuote(sql,base+1,ms)).toBeUndefined();
  expect(await settlementQuote(sql,base+3,ms,base)).toBeUndefined();
  const first=await s.latest();
  expect(first.epoch).toBe(base+1);
  expect(JSON.parse(first.payload).rewards).toMatchObject({quoted_at:pinned.toISOString(),quote_fallback:{source_epoch:base}});
  expect((await s.latest()).signature).toBe(first.signature);
  await sql`UPDATE subnet_epochs SET created_at=now()-interval '7 minutes' WHERE epoch=${base+1}`;
  const second=await s.latest();
  expect(second.epoch).toBe(base+2);
  expect(JSON.parse(second.payload).rewards.quote_fallback.source_epoch).toBe(base);
  expect(await settlementQuote(sql,base+3,ms,base)).toBeUndefined();
  await sql`INSERT INTO subnet_reward_quotes VALUES(${base+3},110000000,${new Date((base+3)*ms-1000)},110,20)`;
  expect(Number((await settlementQuote(sql,base+3,ms,base)).pool_micro_usd)).toBe(110000000);
  await sql`UPDATE subnet_reward_quotes SET pool_micro_usd=1 WHERE epoch=${base}`;
  expect(await settlementQuote(sql,base+1,ms,base)).toBeUndefined();
  await sql`DELETE FROM subnet_reward_quotes WHERE epoch>=${base}`;
  await sql`DELETE FROM subnet_epochs WHERE epoch>=${base}`;
  await sql`DELETE FROM subnet_paid_rosters WHERE epoch>=${base}`;
});

test('DeepSeek enrollment keeps its terms through publication lag and settles 24-hour credits separately in Postgres', async()=>{
  const {DS1214}=await import('../src/deepseek1214');
  const epoch=1100120,ms=4320000,start=(epoch-160)*ms,prepared=start+139*ms;
  const owner='5'+'r'.repeat(47),hotkey='ds-operator';
  const targets=sizeTargets([],undefined,epoch,ms,{start,now:prepared}).filter(t=>t.model===DS1214);
  const plan=planRosterV2(epoch,targets,[{hotkey,owner,model:DS1214,gpus:['a','b','c','d'],zdr:false,observedSlots:4,
    provenSlots:4,ceilingUnits:8,requests:50,launchActive:true,success:1,p95Seconds:20,uptime7d:.99,sshPassRate:1,
    gpuWorkRate:.8,ttftP95Ms:1000,ttftMedianMs:600,latencyBasis:'us'}],{now:prepared});
  expect(plan.members.length).toBe(1);
  expect(plan.totalUnits).toBe(12); // 4 of 12 units earn one third of the 75% capacity budget.
  const checks=[{hotkey,kind:'liveness',ok:true,detail:'miner_version=0.2.7;readiness_v1='+owner+',100'}];
  const stats={[hotkey]:{uptime:1,gated:false}};
  await sql`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
    VALUES(${hotkey},${DS1214},${new Date(prepared-1000)},true,4,4,8,4,'ds-hw','pass','[]','[]')`;
  // Signed epoch with no sample before this hotkey first joined.
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch-19},'{"stats":{}}','x')`;
  for(let i=1;i<=18;i++)
    await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch-i},${JSON.stringify({stats})},'x')`;
  const settle=async(n:number)=>{
    await sql`INSERT INTO subnet_paid_rosters(epoch,published_at,plan)
      VALUES(${n},${new Date(prepared)},${JSON.stringify({...plan,epoch:n})}::text::jsonb)`;
    await sql`INSERT INTO subnet_reward_quotes VALUES(${n},100000000,${new Date(n*ms-1000)},100,20)`;
    return rewardSettlement(sql,n,ms,'burn',stats,true,countVersionSamples(checks),{from:epoch-5,checks},
      [],undefined,undefined,undefined,undefined,epoch);
  };
  expect((await settle(epoch)).summary).toMatchObject({capacity_pending_micro_usd:25000000,deepseek_launch_vesting_epochs:20,vesting_epochs:60});
  const [balance]=await sql`SELECT launch_pending_micro_usd FROM subnet_capacity_vesting WHERE epoch=${epoch} AND hotkey=${hotkey}`;
  expect(BigInt(balance.launch_pending_micro_usd)).toBe(25000000n);
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${JSON.stringify({stats})},'x')`;
  expect((await settle(epoch+1)).summary).toMatchObject({capacity_pending_micro_usd:0,capacity_vested_micro_usd:25000000,capacity_released_micro_usd:25000000});
});

test('live DeepSeek roster preview opens after verified checks, accepts 50 funded jobs, and returns to 100 on day seven',async()=>{
  const {DS1214:model}=await import('../src/deepseek1214');
  const hotkey='5'+'u'.repeat(47), owner='5'+'v'.repeat(47), ms=4320000;
  const start=Date.now()-3600000, registration=new Date(start-86400000);
  let now=start+3600000;
  const from=Math.floor(now/ms)+60;
  const cards=Array.from({length:4},(_,i)=>({uuid:'GPU-1234567'+i+'-0000-0000-0000-000000000000',class:'rtxpro6000',memory_gib:95}));
  await sql.unsafe('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS created_at text, ADD COLUMN IF NOT EXISTS claimed_at text, ADD COLUMN IF NOT EXISTS completed_at text');
  await sql`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,signed_at,signature,registered_at)
    VALUES(${hotkey},'h',22,'kitani',${registration},'s',${registration})`;
  const refreshChecks=async()=>{
    await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,gpus,trigger,checked_at)
      VALUES(${hotkey},'active',true,${JSON.stringify(cards)}::text::jsonb,'schedule',${new Date(now-60000)})`;
    for(const g of cards)await sql`INSERT INTO subnet_gpu_claims(uuid,hotkey,last_seen) VALUES(${g.uuid},${hotkey},${new Date(now)})
      ON CONFLICT(uuid) DO UPDATE SET last_seen=EXCLUDED.last_seen`;
    await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail,created_at)
      VALUES(${hotkey},1,'liveness',true,${'miner_version=0.2.7;readiness_v1='+owner+',100'},${new Date(now-1000)})`;
  };
  await refreshChecks();
  const live=()=>[{hotkey,owner,models:[model]}];
  const r=new PaidRostersV2(sql,from,ms,live,{livenessSeconds:300,barMs:6000},()=>now);
  await r.refresh();
  expect(r.view().deepseek_launch.phase).toBe('awaiting_peer_test');
  expect(r.lookup(hotkey).evidence[0]).toMatchObject({qualified:false,progress:{required_requests:50}});
  expect(r.lookup(hotkey).evidence[0]?.qualification).toContain('independent');
  expect(r.lookup(hotkey).v2?.vesting.of).toBe(24);
  expect(r.view().preview?.targets.some(t=>t.model===model)).toBe(false);
  await sql`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
    VALUES(${hotkey},${model},${new Date(start)},true,4,4,8,4,${hardwareKey(registration,cards.map(g=>g.uuid))},'pass','[]','[]')`;
  await sql`INSERT INTO api_keys VALUES('ds-test-key','ds-test-buyer')`;
  for(let i=0;i<50;i++){
    const id='ds-test-'+i,at=new Date(start+1000+i*30000);
    await sql`INSERT INTO jobs(id,api_key_id,status,charged_cost_usd,created_at,completed_at)
      VALUES(${id},'ds-test-key','completed',1,${at.toISOString()},${new Date(+at+10000).toISOString()})`;
    await sql`INSERT INTO subnet_served(job_id,hotkey,model,epoch,usd,zdr,region,normalized_ttft_ms,created_at)
      VALUES(${id},${hotkey},${model},1,0,false,'US',600,${at})`;
    await sql`INSERT INTO subnet_funding_events(job_id,delta,funded_at,occurred_at) VALUES(${id},1000000,${at},${at})`;
  }
  now+=310000;
  await r.refresh();
  expect(r.view().deepseek_launch.phase).toBe('active');
  expect(r.lookup(hotkey).evidence[0]).toMatchObject({qualified:true,progress:{requests:50,required_requests:50}});
  expect(r.lookup(hotkey).v2).toMatchObject({tier:'open',vesting:{of:24},position:{model,role:'primary',units:4}});
  now=start+7*86400000;
  await refreshChecks();
  await r.refresh();
  expect(r.view().deepseek_launch.phase).toBe('standard');
  expect(r.lookup(hotkey).evidence[0]).toMatchObject({qualified:false,progress:{requests:50,required_requests:100}});
  expect(r.lookup(hotkey).v2?.vesting.of).toBe(72);
});

test('live settlement pays a locked, fully vested entrant only with matching evidence',async()=>{
  const ms=4320000, epoch=Math.floor(Date.now()/ms)-1, start=epoch*ms;
  const model='qwen/qwen4-35b-a3b', hotkey='5'+'J'.repeat(47),owner='5'+'L'.repeat(47);
  const registered=new Date(start-90*ms),gpus=['gpu'];
  const targets=sizeTargets([],undefined,epoch,ms).map(t=>({...t,primary:t.model===model&&t.tier==='open'?1:0,reserve:0}));
  const c={hotkey,owner,model,gpus,zdr:false,observedSlots:4,provenSlots:4,ceilingUnits:1,
    requests:200,success:1,p95Seconds:20,uptime7d:.99,sshPassRate:1,gpuWorkRate:.8,ttftP95Ms:1000,ttftMedianMs:600,latencyBasis:'us' as const};
  const stats={[hotkey]:{uptime:1,gated:false}};
  const checks=[{hotkey,kind:'liveness',ok:true,detail:'miner_version=0.2.8;readiness_v1='+owner+',100'}];
  await sql.begin(async tx=>{
    await tx`DELETE FROM subnet_epochs`;
    await tx`INSERT INTO subnet_epochs(epoch,payload,signature)
      SELECT n,${JSON.stringify({stats})},'sig' FROM generate_series(${epoch-62}::int,${epoch-1}::int) n`;
    for(const plan of [planRosterV2(epoch,targets,[]),planRosterV2(epoch+20,targets,[c])])
      await tx`INSERT INTO subnet_paid_rosters VALUES(${plan.epoch},${new Date(start-1000)},${JSON.stringify(plan)}::text::jsonb)`;
    await tx`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(start-1000)},100,20)`;
    await tx`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,inference_port,signed_at,signature,registered_at)
      VALUES (${hotkey},'test',22,'test',8000,now(),'test',${registered})`;
    await tx`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
      VALUES(${hotkey},${model},${new Date(start-5000)},true,4,1,1,4,${hardwareKey(registered,gpus)},'pass','[]','[]')`;
    const settle=(ok=true)=>tx.savepoint(db=>rewardSettlement(db,epoch,ms,'burn',stats,true,countVersionSamples(checks),
      {from:epoch,checks,seatCheck:()=>ok},[],undefined,undefined,undefined,undefined,epoch));
    expect((await settle(false)).weights).toEqual([{hotkey:'burn',weight:1}]);
    const result=await settle();
    expect(result.summary).toMatchObject({seat_protection:{term:epoch+20,hotkeys:[hotkey],micro_usd:5000}});
    expect(result.weights).toContainEqual({hotkey,weight:0.00005});
    stats[hotkey].uptime=.9;
    expect((await settle()).weights).toEqual([{hotkey:'burn',weight:1}]);
    stats[hotkey].uptime=1;
    await tx`UPDATE subnet_load_tests SET hardware='changed' WHERE hotkey=${hotkey}`;
    expect((await settle()).weights).toEqual([{hotkey:'burn',weight:1}]);
    throw Error('rollback seat test');
  }).catch(e=>{if(e.message!=='rollback seat test') throw e;});
});

test('a reviewed gate can fill only a matching published vacancy between two proven seats',async()=>{
  const ms=4320000, epoch=Math.floor(Date.now()/ms)-1, start=epoch*ms;
  const model='z-ai/glm-5.3-flash-uncensored', hotkey='5'+'Z'.repeat(47),owner='5'+'H'.repeat(47);
  const registered=new Date(start-120*ms), gpus=['gpuA','gpuB','gpuC','gpuD'];
  const targets=sizeTargets([],undefined,epoch,ms).map(t=>({...t,primary:t.model===model&&t.tier==='open'?3:0,reserve:0}));
  const c={hotkey,owner,model,gpus,zdr:false,observedSlots:16,provenSlots:16,ceilingUnits:8,
    requests:200,success:1,p95Seconds:20,uptime7d:.99,sshPassRate:1,gpuWorkRate:.8,ttftP95Ms:1000,ttftMedianMs:600,latencyBasis:'us' as const};
  const holder={...c,hotkey:'other',owner:'other-owner',gpus:['other-gpu']};
  const prior=planRosterV2(epoch-1,targets,[c],{now:start-41*ms});
  const current=planRosterV2(epoch,targets,[holder],{now:start-21*ms});
  const next=planRosterV2(epoch+20,targets,[c],{now:start-ms});
  const stats={[hotkey]:{uptime:1,gated:false}};
  const checks=[{hotkey,kind:'liveness',ok:true,detail:'miner_version=0.2.8;readiness_v1='+owner+',100'}];
  await sql.begin(async tx=>{
    await tx`DELETE FROM subnet_epochs`;
    await tx`INSERT INTO subnet_epochs(epoch,payload,signature)
      SELECT n,${JSON.stringify({stats})},'sig' FROM generate_series(${epoch-80}::int,${epoch-1}::int) n`;
    await tx`UPDATE subnet_epochs SET payload=${JSON.stringify({stats:{[hotkey]:{uptime:1,gated:true}}})} WHERE epoch=${epoch-22}`;
    for(const plan of [prior,current,next])
      await tx`INSERT INTO subnet_paid_rosters VALUES(${plan.epoch},${new Date(plan.preparedAt)},${JSON.stringify(plan)}::text::jsonb)`;
    await tx`INSERT INTO subnet_reward_quotes VALUES(${epoch},100000000,${new Date(start-1000)},100,20)`;
    await tx`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,inference_port,signed_at,signature,registered_at)
      VALUES (${hotkey},'test',22,'test',8000,now(),'test',${registered})`;
    await tx`INSERT INTO subnet_load_tests(hotkey,model,tested_at,conclusive,proven,units,ceiling_units,advertised,hardware,output_check,levels,group_hotkeys)
      VALUES(${hotkey},${model},${new Date(start-5000)},true,16,8,8,16,${hardwareKey(registered,gpus)},'pass','[]','[]')`;
    const [bad]=await tx`INSERT INTO subnet_checks(hotkey,epoch,kind,model,ok,detail,created_at)
      VALUES(${hotkey},${epoch-22},'verifier',${model},false,'disagreed_with_majority',${new Date(start-22*ms)}) RETURNING id`;
    const settle=(ok=true)=>tx.savepoint(db=>rewardSettlement(db,epoch,ms,'burn',stats,true,countVersionSamples(checks),
      {from:epoch,checks,seatCheck:()=>ok},[],undefined,undefined,undefined,undefined,epoch));
    const fill=async(ok=true)=>(await settle(ok)).summary as {vacancy_fill?:unknown;seat_protection?:unknown};
    expect((await fill()).vacancy_fill).toBeUndefined();
    await tx`INSERT INTO subnet_verifier_reviews(check_id,reason,restore_vesting) VALUES(${bad.id},'fixture',true)`;
    expect((await fill(false)).vacancy_fill).toBeUndefined();
    const result=await settle();
    const valid=checks[0].detail;
    checks[0].detail=valid.replace('0.2.8','0.2.7');
    expect((await fill()).vacancy_fill).toBeUndefined();
    checks[0].detail=valid;
    // Only four of the eight prior/next units are actually free.
    expect(result.summary).toMatchObject({paid_units:12,load_tested_units:4,
      vacancy_fill:{term:epoch+20,units:4,hotkeys:[hotkey],micro_usd:25000000}});
    expect(result.summary).not.toHaveProperty('seat_protection');
    expect(result.weights).toContainEqual({hotkey,weight:.25});
    expect((await tx`SELECT plan FROM subnet_paid_rosters WHERE epoch=${epoch}`)[0].plan).toEqual(current);
    const other='qwen/qwen4-35b-a3b';
    const fleetTargets=targets.map(t=>t.model===other && t.tier==='open'?{...t,primary:1}:t);
    const fleet={...holder,hotkey:'second-host',owner,model:other,gpus:['second-gpu'],provenSlots:4,ceilingUnits:1};
    const replaceCurrent=async(plan:typeof current)=>{
      await tx`UPDATE subnet_paid_rosters SET plan=${JSON.stringify(plan)}::text::jsonb WHERE epoch=${epoch}`;
    };
    await replaceCurrent(planRosterV2(epoch,fleetTargets,[holder,fleet],{now:start-21*ms}));
    expect((await fill()).vacancy_fill).toMatchObject({units:4,hotkeys:[hotkey]});
    await replaceCurrent(planRosterV2(epoch,fleetTargets,[holder,{...fleet,gpus:[gpus[0]]}],{now:start-21*ms}));
    expect((await fill()).vacancy_fill).toBeUndefined();
    await replaceCurrent(planRosterV2(epoch,targets,[{...holder,owner}],{now:start-21*ms}));
    expect((await fill()).vacancy_fill).toBeUndefined();
    await replaceCurrent(current);
    for(const diff of [{tier:'zdr'},{gpus:['replacement']},{model:'qwen/qwen4-35b-a3b'},{owner:'changed'},{person:'other'}]) {
      const plan={...prior,members:[{...prior.members[0],...diff}]};
      await tx`UPDATE subnet_paid_rosters SET plan=${JSON.stringify(plan)}::text::jsonb WHERE epoch=${epoch-1}`;
      expect((await fill()).vacancy_fill).toBeUndefined();
    }
    await tx`UPDATE subnet_paid_rosters SET plan=${JSON.stringify(prior)}::text::jsonb WHERE epoch=${epoch-1}`;
    await tx`UPDATE subnet_checks SET created_at=${new Date(start-20*ms)} WHERE id=${bad.id}`;
    expect((await fill()).vacancy_fill).toBeUndefined();
    await tx`UPDATE subnet_checks SET created_at=${new Date(start-22*ms)} WHERE id=${bad.id}`;
    await tx`INSERT INTO subnet_checks(hotkey,epoch,kind,model,ok,detail,created_at)
      VALUES(${hotkey},${epoch-23},'spot',${model},false,'mismatch',${new Date(start-23*ms)})`;
    expect((await fill()).vacancy_fill).toBeUndefined();
    throw Error('rollback vacancy test');
  }).catch(e=>{if(e.message!=='rollback vacancy test') throw e;});
});

test('roster uptime counts completed UTC slots once, even at the rolling week boundary', async () => {
  const slot = 300_000, end = Date.parse('2026-12-28T14:25:00Z'), start = end - 2016 * slot;
  const hotkey = '5' + 'w'.repeat(47), owner = '5' + 'v'.repeat(47);
  const model = 'qwen/qwen4-35b-a3b-uncensored', live = [{hotkey, owner, models: [model]}];
  const uuid = 'GPU-ada30000-0000-0000-0000-000000000000';
  await sql.unsafe('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS created_at text, ADD COLUMN IF NOT EXISTS claimed_at text, ADD COLUMN IF NOT EXISTS completed_at text');
  await sql`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,signed_at,signature,registered_at)
    VALUES(${hotkey},'h',22,'kitani',${new Date(start)},'s',${new Date(start)})`;
  await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,gpus,trigger,checked_at)
    VALUES(${hotkey},'active',true,${JSON.stringify([{uuid, class:'rtx5090'}])}::text::jsonb,'schedule',${new Date(end - slot)})`;
  await sql`INSERT INTO subnet_gpu_claims(uuid,hotkey,last_seen) VALUES(${uuid},${hotkey},${new Date(end)})`;
  const probe = (at:number, ok=true, key=hotkey) => sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,created_at)
    VALUES(${key},1,'liveness',${ok},${new Date(at)})`;
  const uptime = async (now:number, seconds=300) => {
    const [c] = await rosterCandidatesV2(sql,live,now,new Map(),{livenessSeconds:seconds,wallets:[]});
    return c?.uptime7d;
  };

  // Seven missed slots. Last week's first probe completed 53 seconds
  // before the replacement does this week. Neither timing should change rank.
  await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,created_at)
    SELECT ${hotkey},1,'liveness',true,${new Date(start)}::timestamptz + make_interval(secs=>g*300+49)
    FROM generate_series(0,2015) g WHERE g NOT BETWEEN 10 AND 16`;
  expect(await uptime(end)).toBe(2009 / 2016);
  expect(await uptime(end + 50000)).toBe(2009 / 2016);
  await probe(end + 102000);
  for (const t of [102000, slot - 1, slot])
    expect(await uptime(end + t)).toBe(2009 / 2016);

  // The left boundary counts, the current slot and anything later do not.
  await probe(start - 1);
  await probe(start);
  await probe(end - 1);
  await probe(end);
  await probe(end + slot * 2);
  await probe(start + 11 * slot, true, owner);
  await probe(start + 12 * slot, false);
  expect(await uptime(end)).toBe(2009 / 2016);
  // A duplicate success cannot erase a recorded failure in the same slot.
  await probe(end - 2, false);
  expect(await uptime(end + slot - 1)).toBe(2008 / 2016);
  expect(await uptime(end + slot)).toBe(2008 / 2016);

  await sql`DELETE FROM subnet_checks WHERE hotkey IN (${hotkey},${owner})`;
  await probe(start);
  await probe(end - 1);
  await probe(end);
  expect(await uptime(end)).toBe(2 / 2016);
  expect(await uptime(end + 2 * slot)).toBe(2 / 2016);
  expect(await uptime(end + 4 * slot)).toBeUndefined(); // stale despite historical credit
  // The same boundaries follow the configured scheduler interval.
  await sql`DELETE FROM subnet_checks WHERE hotkey=${hotkey}`;
  await probe(end);
  expect(await uptime(end)).toBe(0);
  expect(await uptime(end + slot, 900)).toBe(1 / 672);
});
