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
