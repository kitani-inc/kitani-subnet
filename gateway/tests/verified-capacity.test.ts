import { afterAll, beforeEach, expect, test } from 'bun:test';
import { encodeAddress } from '@polkadot/util-crypto';
import { createHash, randomUUID } from 'node:crypto';
import { capacityIdentitySamples } from '../src/reward-identity';
import { allocateRewards } from '../src/miner-rewards';
import { readinessEvidence } from '../src/reward-readiness';
import { computeWeights, Epochs } from '../src/scoring';
import { initializeTestDatabase, testDatabase } from './db';

const sql = testDatabase();
const address = (n: number) => encodeAddress(new Uint8Array(32).fill(n),42);
const hot = address(1), cold = address(2), other = address(3);
const epoch = 400000, epochMs = 360 * 12000;
const detail = readinessEvidence(cold, 500, '0.2.5');
beforeEach(async () => {
  await initializeTestDatabase(sql);
  await sql`TRUNCATE provider_sumsub_enrollments, provider_sumsub_identity_claims, provider_legacy_name_reviews, provider_legacy_namesake_decisions, provider_legacy_identity_refs, provider_applications, provider_documents, provider_operator_agreements`;
});
afterAll(async () => { await sql.close(); });

async function probe(claim = detail, ok = true) {
  const [r] = await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,ok,detail,capacity_identity_eligible)
    VALUES(${hot},${epoch},'liveness',${ok},${claim},true) RETURNING capacity_identity_eligible`;
  return r.capacity_identity_eligible;
}
async function contract(version: string, state: string, linked: string | null = cold) {
  const id = randomUUID(), digest = createHash('sha256').update('test contract').digest('hex');
  await sql`INSERT INTO provider_applications(id,hotkey,coldkey,status,legal_name,entity,registration_number,address,email,hosting_provider,models,
    signer_name,signer_title,agreement_version,agreement_text,agreement_sha256,signed_at,signed_ip,
    hotkey_signature,hotkey_message,coldkey_signature,coldkey_message)
    VALUES(${id},${hot},${linked},${state},'example','','','example','test@example.invalid','test','M','tester','operator',${version},
      'test contract',${digest},now(),'127.0.0.1',${version === 'v3' ? null : 'proof'},'login',${version === 'v3' ? 'proof' : null},'login')`;
  return id;
}
test('time-of-probe decisions bind the current registered owner to a real full agreement and production KYC', async () => {
  expect(await probe()).toBeNull();
  await sql`INSERT INTO subnet_capacity_identity_policy DEFAULT VALUES`;
  expect(await probe()).toBe(false); // supplied true cannot bypass the trigger
  await sql`INSERT INTO subnet_zdr_coldkeys(coldkey,status,verification_method,verification_source)
    VALUES(${cold},'verified','manual','legacy_enabled_hotkey')`;
  await sql`INSERT INTO provider_operator_agreements VALUES(${cold},'coldkey-v1','management','hash','login','proof',now())`;
  expect(await probe()).toBe(false);
  const id = await contract('v2','approved',null);
  expect(await probe()).toBe(false);
  await sql`UPDATE subnet_zdr_coldkeys SET verification_source='portal_manual_review',source_application_id=${id} WHERE coldkey=${cold}`;
  expect(await probe()).toBe(true);
  await sql`UPDATE provider_applications SET coldkey=${cold},agreement_version='v1' WHERE id=${id}`;
  expect(await probe()).toBe(true);
  expect(await probe(readinessEvidence(other,500,'0.2.5'))).toBe(false);
  expect(await probe(readinessEvidence(cold,500,'0.2.5',true))).toBe(false);
  await sql`UPDATE subnet_zdr_coldkeys SET verification_method='sumsub',verification_source='sumsub:sandbox'`;
  expect(await probe()).toBe(false);
  await sql`UPDATE subnet_zdr_coldkeys SET verification_source='sumsub:production'`;
  await sql`UPDATE provider_applications SET status='withdrawn' WHERE id=${id}`;
  expect(await probe()).toBe(false);
  const v3 = await contract('v3','awaiting_id');
  expect(await probe()).toBe(false); // source text alone cannot stand in for an approved live enrollment
  await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey,status) VALUES('production',${cold},'approved')`;
  expect(await probe()).toBe(true);
  await sql`INSERT INTO provider_identity_bans(coldkey,reviewed_by,reason) VALUES(${cold},'test reviewer','confirmed example')`;
  expect(await probe()).toBe(false);
  await sql`DELETE FROM provider_identity_bans WHERE coldkey=${cold}`;
  await sql`UPDATE provider_applications SET agreement_sha256='invalid' WHERE id=${v3}`;
  expect(await probe()).toBe(false);
  await sql`UPDATE provider_applications SET status='approved' WHERE id=${id}`;
  await sql`UPDATE subnet_zdr_coldkeys SET status='revoked'`;
  expect(await probe()).toBe(false);
  const [r] = await sql`SELECT count(*) FILTER (WHERE capacity_identity_eligible)::int AS n FROM subnet_checks`;
  expect(r.n).toEqual(3); // later revocation preserves the earlier decisions
});
test('unverified miners still earn the same paid-request amount; unearned non-request money burns in every scoring mode', async () => {
  const check = (ok: boolean | null) => ({hotkey:hot, kind:'liveness',ok:true,capacity_identity_eligible:ok});
  const inputs = [{hotkey:hot,capacity:3,cash:1000n,debit:0n},{hotkey:other,capacity:3,cash:1000n,debit:0n}];
  const cases = [[false,false],[false,true],[null,false],[true,true]] as const;
  for (const trial of cases) {
    const checks = [...trial.map(check), {...check(true), hotkey:other}];
    const identity = capacityIdentitySamples(checks);
    const fraction = trial.filter(x=>x!==false).length / trial.length;
    const v3 = allocateRewards(10000n,inputs,'burn',new Map(),undefined,identity);
    expect(v3.accounts[0]!.base).toBe(BigInt(3750*fraction));
    expect(v3.accounts[1]!.base).toBe(3750n);
    expect(v3.accounts[0]!.usage).toBe(700n);
    expect(v3.identityWithheld).toBe(BigInt(3750*(1-fraction)));
    expect(v3.burned + v3.accounts.reduce((s,a)=>s+a.base+a.usage,0n)).toBe(10000n);
    for (const work of [true,false]) {
      const w = computeWeights(checks.filter(c => c.hotkey===hot),[{hotkey:hot,usd:10}], 'burn', [{hotkey:hot,n:1}],work,2,new Map(),identity);
      expect(w.weights.find(p=>p.hotkey===hot)!.weight).toBeCloseTo(work ? 0.95+0.05*fraction : 0.65+0.35*fraction,10);
    }
  }
  const carried = allocateRewards(10000n, inputs, 'burn', new Map(), undefined, new Map());
  expect(carried.accounts.map(a => a.base)).toEqual([0n,0n]);
  expect(carried.accounts[0]!.usage).toBe(700n);
  await sql`INSERT INTO subnet_capacity_identity_policy DEFAULT VALUES`;
  await probe();
  await sql`INSERT INTO subnet_verifications(hotkey,epoch,model) VALUES(${hot},${epoch},'model')`;
  const epochs = new Epochs(sql,'42'.repeat(32),132,360,'burn',()=>epochMs*(epoch+1));
  epochs.verifyRewardBurn = async () => 100;
  const p = JSON.parse((await epochs.close(epoch)).payload);
  expect(p.weights).toEqual([{hotkey:'burn',weight:1}]);
  expect(p.identity_withheld_weight).toBe(1);
});
