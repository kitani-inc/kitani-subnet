import {afterAll, expect, test} from 'bun:test';
import {testDatabase} from './db';
import {deviceClaimer} from '../src/device-claims';

const sql = testDatabase();
afterAll(() => sql.close());
test('one active claim per verified device and model across concurrent hotkeys', async () => {
  await sql.unsafe(await Bun.file(new URL('../schema/103-device-claims.sql',import.meta.url)).text());
  await sql`TRUNCATE subnet_device_claims`;
  const claim = deviceClaimer(sql), device = 'a'.repeat(64), expiry = new Date(Date.now()+60_000);
  const results = await Promise.all(['a','b'].map(key => claim(device,'model',key,expiry)));
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = results[0] ? 'a' : 'b';
  expect(await claim(device,'model',winner,expiry)).toBe(true);
  expect(await claim(device,'another-model','c',expiry)).toBe(true);
  expect(await claim('b'.repeat(64),'model','c',expiry)).toBe(true);
  await sql`UPDATE subnet_device_claims SET expires=now()-interval '1 second'`;
  expect(await claim(device,'model','c',expiry)).toBe(true);
});
