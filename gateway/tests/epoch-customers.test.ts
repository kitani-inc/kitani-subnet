import { afterAll, beforeEach, expect, test } from 'bun:test';
import { Epochs } from '../src/scoring';
import { initializeTestDatabase, testDatabase } from './db';

const sql = testDatabase(), start = Date.UTC(2026, 11, 2);
let now = start;
beforeEach(async () => { now = start; await initializeTestDatabase(sql); });
afterAll(() => sql.close());

test('the customer cap applies per billing account: one user splitting traffic over many keys is still one customer', async () => {
  const e = new Epochs(sql, '44'.repeat(32), 132, 360, 'OWNER', () => now), epoch = e.current();
  await sql`INSERT INTO api_keys(id,user_id) VALUES ('w1','whale'),('w2','whale'),('w3','whale'),('w4','whale'),('a','u1'),('b','u2'),('c','u3'),('solo',NULL)`;
  const jobs: [string, string, string, number][] = [
    ['j1', 'SELF', 'w1', 25], ['j2', 'SELF', 'w2', 25], ['j3', 'SELF', 'w3', 25], ['j4', 'SELF', 'w4', 25],
    ['j5', 'HONEST', 'a', 5], ['j6', 'HONEST', 'b', 5], ['j7', 'HONEST', 'c', 5], ['j8', 'HONEST', 'solo', 5]];
  for (const [job, hotkey, key, usd] of jobs) {
    await e.recordServed(job, hotkey, 'm');
    await sql`INSERT INTO jobs(id,status,charged_cost_usd,api_key_id) VALUES(${job},'completed',${usd},${key})`;
  }
  for (const h of ['SELF', 'HONEST']) for (let i = 0; i < 13; i++) await e.recordCheck(h, 'liveness', true);
  now += 360 * 12 * 1000;
  const { stats } = JSON.parse((await e.close(epoch)).payload);
  // Four keys of one user: 100 of 120 paid, counted as a quarter of the total, not as four uncapped customers.
  expect(stats.SELF.usd / (stats.SELF.usd + stats.HONEST.usd)).toBeCloseTo(0.25);
  expect(stats.HONEST.usd).toBeCloseTo(20);
});

test('one legacy mismatch cannot gate an epoch, confirmed pairs and unrelated integrity failures still gate', async()=>{
  const e=new Epochs(sql,'44'.repeat(32),132,360,'OWNER',()=>now), epoch=e.current();
  for(const h of ['one','two','confirmed','other']) await e.recordCheck(h,'liveness',true);
  for(const h of ['one','two','two']) await e.recordCheck(h,'verifier',false,'m','known_answer_failed');
  await e.recordCheck('confirmed','verifier',false,'m','known_answer_confirmed');
  await e.recordCheck('other','spot',false,'m','missing_logprobs');
  now+=360*12000;
  const signed=await e.close(epoch), stats=JSON.parse(signed.payload).stats;
  expect(stats.one.gated).toBe(false);
  for(const h of ['two','confirmed','other']) expect(stats[h].gated).toBe(true);
  expect((await e.close(epoch)).payload).toBe(signed.payload);
});

test('explicit vesting review covers an isolated legacy mismatch only and preserves signed data', async()=>{
  const {readVestingHistory}=await import('../src/roster-v2');
  const epoch=416047;
  const payload=JSON.stringify({stats:{miner:{uptime:1,gated:true}}});
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${payload},'x')`;
  const [row]=await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail)
    VALUES(${epoch},'miner','verifier',false,'known_answer_failed') RETURNING id`;
  const blocked=async()=> (await readVestingHistory(sql,epoch+1,1))[0]?.miner.gated;
  expect(await blocked()).toBe(true);
  await sql`INSERT INTO subnet_verifier_reviews(check_id,reason,restore_vesting) VALUES(${row.id},'reviewed isolated probe',true)`;
  expect(await blocked()).toBe(false);
  await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail) VALUES(${epoch},'miner','verifier',false,'known_answer_confirmed')`;
  expect(await blocked()).toBe(true);
  expect((await sql`SELECT payload FROM subnet_epochs WHERE epoch=${epoch}`)[0].payload).toBe(payload);
});

test('reviewed rental conflict restores only vesting after a same-epoch hardware pass',async()=>{
  const {readVestingHistory}=await import('../src/roster-v2');
  const epoch=420000;
  const payload=JSON.stringify({stats:{miner:{uptime:1,gated:true}}});
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${payload},'x')`;
  const [row]=await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail,created_at)
    VALUES(${epoch},'miner','hardware',false,'hardware:gpu_claimed_by_another_hotkey',now()-interval '2 minutes') RETURNING id`;
  const blocked=async()=> (await readVestingHistory(sql,epoch+1,1))[0]?.miner.gated;
  await sql`INSERT INTO subnet_verifier_reviews(check_id,reason,restore_vesting) VALUES(${row.id},'reviewed stale rental',true)`;
  expect(await blocked()).toBe(true);
  await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail) VALUES(${epoch},'miner','hardware',true,'hardware:pass')`;
  expect(await blocked()).toBe(false);
  await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail) VALUES(${epoch},'miner','verify',false,'spread_mismatch')`;
  expect(await blocked()).toBe(true);
  expect((await sql`SELECT payload FROM subnet_epochs WHERE epoch=${epoch}`)[0].payload).toBe(payload);
});

test('restart liveness gap holds an existing challenge without credit or eligibility',async()=>{
  const {restartProbePending}=await import('../src/roster-v2');
  const {advanceChallenges}=await import('../src/emissions-v2');
  const minute=60_000, boot=start+12*minute, key='model|open|miner';
  const check=(at:number,ok:boolean)=>sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,created_at)
    VALUES(1,'miner','liveness',${ok},${new Date(at)})`;
  await check(start,true);
  const gap=boot+7*minute;
  expect(await restartProbePending(sql,'miner',boot,gap)).toBe(true);
  expect(await restartProbePending(sql,'offline',boot,gap)).toBe(false);
  expect(await restartProbePending(sql,'miner',boot,boot+10*minute)).toBe(false);
  expect(await restartProbePending(sql,'miner',start+28*minute,start+31*minute)).toBe(false);
  const held=advanceChallenges(new Map([[key,start]]),new Map(),new Set(),new Set([key]),gap);
  expect(held.ready.size).toBe(0);
  expect(held.pauses.get(key)).toBe(gap);
  await check(gap+1,true);
  expect(await restartProbePending(sql,'miner',boot,gap+2)).toBe(false);
  const resumed=advanceChallenges(held.clocks,held.pauses,new Set([key]),new Set(),gap+5*minute);
  expect(resumed.clocks.get(key)).toBe(start+5*minute);
  await check(gap+3,false);
  expect(await restartProbePending(sql,'miner',boot,gap+4)).toBe(false);
});

test('restart reviews preserve only clean, reviewed streaks and leave signed uptime untouched',async()=>{
  const {readVestingHistory}=await import('../src/roster-v2');
  const {cleanStreak}=await import('../src/emissions-v2');
  const epoch=420100,keys=['clean','failed','gate','absent','unreviewed','few','single'];
  const stats=Object.fromEntries(keys.map(k=>[k,{uptime:k==='absent'?.5:.75,gated:k==='gate'}]));
  const payload=JSON.stringify({stats});
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${payload},'x')`;
  const ids:string[]=[];
  for(const key of keys){
    const rows=await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok)
      SELECT ${epoch},${key},'liveness',true FROM generate_series(1,${key==='few'?8:9}::int) RETURNING id`;
    if(key!=='unreviewed') ids.push(String(rows[0].id));
    await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail)
      SELECT ${epoch},${key},'verify',true,'admission:pass' FROM generate_series(1,${key==='single'?1:4}::int)`;
  }
  await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok) VALUES(${epoch},'failed','liveness',false)`;
  expect((await readVestingHistory(sql,epoch+1,1))[0]?.clean.uptime).toBe(.75);
  expect((await readVestingHistory(sql,epoch+1,1,{epoch:epoch-1,checkIds:ids}))[0]?.clean.uptime).toBe(.75);
  const [reviewed]=await readVestingHistory(sql,epoch+1,1,{epoch,checkIds:ids});
  for(const k of keys) expect(cleanStreak(k,reviewed!,[])).toBe(k==='clean'?1:0);
  expect((await sql`SELECT payload FROM subnet_epochs WHERE epoch=${epoch}`)[0].payload).toBe(payload);
});
