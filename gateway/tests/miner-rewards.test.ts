import { capacityIdentitySamples } from '../src/reward-identity';
import { countVersionSamples } from '../src/version-weights';
import {planRoster,ROSTER_TARGETS} from '../src/paid-roster';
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
