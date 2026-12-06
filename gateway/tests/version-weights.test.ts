import { afterAll, beforeEach, expect, test } from 'bun:test';
import { Epochs } from '../src/scoring';
import { countVersionSamples, versionAdjustment, versionEvidence, versionPolicy } from '../src/version-weights';
import { initializeTestDatabase, testDatabase } from './db';

const sql = testDatabase();
const epochMs = 360 * 12000;
beforeEach(async () => initializeTestDatabase(sql));
afterAll(() => sql.close());

test('only observed old releases are discounted, with no redistribution across other miners', () => {
  const checks = ['0.2.2', '0.2.5', '0.2.10', undefined].map(v => ({
    hotkey: 'mixed', kind: 'liveness', ok: true, detail: versionEvidence(v),
  }));
  const samples = countVersionSamples([...checks, { ...checks[0], ok: false }, { ...checks[0], kind: 'verify' }]);
  expect(samples.get('mixed')).toEqual({ outdated: 1, current: 2, unknown: 1 });
  expect(versionEvidence('0.2.5\nspoof')).toBeUndefined();
  expect(versionPolicy('', async () => 1)).toBeUndefined();
  expect(() => versionPolicy('0', async () => 1)).toThrow();
  const original = [{hotkey:'mixed',weight:0.5}, {hotkey:'other',weight:0.375}, {hotkey:'burn',weight:0.125}];
  expect(versionAdjustment(original, samples, 'burn')).toEqual({withheld:0.0625, weights:[
    {hotkey:'burn',weight:0.1875}, {hotkey:'mixed',weight:0.4375}, {hotkey:'other',weight:0.375}]});
});

test('epoch signing activates prospectively, verifies the burn recipient before moving weight, and replays the stored result', async () => {
  let now = 100 * epochMs;
  const epochs = new Epochs(sql, '77'.repeat(32), 132, 360, 'burn', () => now, 1);
  let verified = false, calls = 0;
  epochs.versionPolicy = versionPolicy('101', async () => { calls++; if (!verified) throw Error('unverified destination'); return 123; });
  const checks = async () => {
    for (const [hotkey, version] of [['old','0.2.4'],['current','0.2.5']]) {
      await epochs.recordCheck(hotkey, 'liveness', true, 'q', versionEvidence(version));
      await epochs.credit(hotkey, 'q');
    }
  };
  await checks();
  now += epochMs;
  expect(JSON.parse((await epochs.close(100)).payload).version_policy).toBeUndefined();
  await checks();
  now += epochMs;
  await expect(epochs.close(101)).rejects.toThrow('version_burn_destination_unverified');
  expect((await epochs.latest(0)).epoch).toBe(100);
  verified = true;
  const signed = await epochs.close(101), p = JSON.parse(signed.payload);
  expect(p.weights).toEqual([{hotkey:'burn',weight:0.25},{hotkey:'current',weight:0.5},{hotkey:'old',weight:0.25}]);
  expect(p.version_policy.withheld_weight).toBe(0.25);
  expect(p.version_policy.burn_registry_block).toBe(123);
  expect(p.version_policy.samples.old).toEqual({outdated:1,current:0,unknown:0});
  await epochs.recordCheck('old','liveness',true,'q',versionEvidence('0.2.5'));
  expect(await epochs.close(101)).toEqual(signed);
  expect(calls).toBe(3);
});
