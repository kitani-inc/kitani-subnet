import { runMigration } from './migration';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { encodeAddress } from '@polkadot/util-crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { legacyDocumentSetDigest, legacyFileConflict, legacyFileEvidenceExists, legacyIdentityReview } from '../src/legacy-identity';

const url = process.env.TEST_DATABASE_URL;
if (!url || !new URL(url).pathname.endsWith('_test')) throw Error('Use a dedicated test database.');
const sql = new SQL(url);
const schema = (name: string) => readFileSync(resolve(import.meta.dir, '../..',name),'utf8');
const legacyMigration = schema('provider/schema/107-legacy-identity.sql');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const address = () => encodeAddress(randomBytes(32),42);
beforeAll(async () => {
  for (const path of ['gateway/schema/100-subnet.sql','gateway/schema/101-subnet-zdr.sql','provider/schema/103-provider.sql',
    'gateway/schema/104-coldkey-zdr.sql','provider/schema/104-provider-coldkeys.sql','provider/schema/105-sumsub.sql'])
    await runMigration(sql, schema(path));
  await runMigration(sql, legacyMigration);
});
afterAll(async () => { await sql.close(); });

test('approved historical evidence, uncertain bindings, byte hashes, and narrowly scoped namesake clearance', async () => {
  // Keep the cross-wallet fixtures out of other tests sharing this database.
  const rollback = new Error('rollback fixtures');
  await expect(sql.begin(async tx => {
    const owner = address(), candidate=address(), applicant='a'.repeat(24);
    async function add(name:string, coldkey:string|null, status:string, reviewer:string) {
      const id=randomUUID();
      await tx`INSERT INTO provider_applications(id,hotkey,coldkey,status,legal_name,entity,registration_number,address,email,hosting_provider,models,
        signer_name,signer_title,agreement_version,agreement_text,agreement_sha256,signed_at,signed_ip,hotkey_signature,hotkey_message,reviewed_at,reviewed_by)
        VALUES(${id},${address()},${coldkey},${status},${name},'Individual','','address','test@example.invalid','host','model',
          ${name},'operator','v2','test contract',${hash('test contract')},now(),'127.0.0.1','sig','msg',now(),${reviewer})`;
      return id;
    }
    const id=await add('Mary Ó’Malley',owner,'approved','reviewer');
    const revoked=await add('Previously Approved',null,'rejected','reviewer');
    await tx`INSERT INTO provider_audit(actor,action,application_id) VALUES('reviewer','approve',${revoked})`;
    await add('Never Approved',owner,'rejected','reviewer');
    await add('Vendor Approved',candidate,'approved','sumsub:production');
    const identity=hash('live HMAC document identity'), otherIdentity=hash('different document identity');
    const image=hash('synthetic original file bytes'), selfie=hash('selfie bytes'), otherImage=hash('recaptured file');
    for (const [kind,sha] of [['id_front',image],['selfie',selfie]]) {
      await tx`INSERT INTO provider_documents(id,application_id,kind,mime,bytes,sha256,purged_at) VALUES(${randomUUID()},${id},${kind},'image/png',12,${sha},now())`;
    }
    await tx.unsafe(legacyMigration.replace(/^BEGIN;$/m,'').replace(/^COMMIT;$/m,''));
    const review = (ck:string,names:string[], docs=[identity], app=applicant) => legacyIdentityReview(tx,ck,app,names,docs);
    expect(await review(candidate,['OMALLEY Mary'])).toBe(true);
    expect(await review(owner,['OMALLEY Mary'])).toBe(false);
    expect(await review(owner,['Another Signer'])).toBe(true);
    expect(await review(candidate,['M. Other'],[identity],'c'.repeat(24))).toBe(false);
    expect(await review(candidate,[])).toBe(true);
    expect(await review(candidate,['Previously Approved'],[identity],'d'.repeat(24))).toBe(true); // no invented same-owner binding
    expect(await review(candidate,['Never Approved','Vendor Approved'],[identity],'e'.repeat(24))).toBe(false);
    expect(await legacyFileEvidenceExists(tx,candidate)).toBe(true);
    expect(await legacyFileConflict(tx,candidate,[image])).toBe(true);
    expect(await legacyFileConflict(tx,owner,[image])).toBe(false);
    expect(await legacyFileConflict(tx,candidate,[selfie,otherImage])).toBe(false);
    await tx`UPDATE provider_applications SET status='rejected' WHERE id=${id}`;
    expect(await review(candidate,['Mary Omalley'])).toBe(true);
    await tx`INSERT INTO provider_legacy_namesake_decisions(application_id,coldkey,applicant_id,document_set_digest,reviewed_by,evidence_reference)
      VALUES(${id},${candidate},${applicant},${legacyDocumentSetDigest([identity])},'reviewer','private-case-example')`;
    expect(await review(candidate,['Mary Omalley'])).toBe(false);
    const [replay] = await tx`SELECT public.kitani_new_legacy_clearance(${candidate},${applicant},'2000-01-01'::timestamptz) AS allowed,
      public.kitani_new_legacy_clearance(${owner},${applicant},'2000-01-01'::timestamptz) AS other_wallet,
      public.kitani_new_legacy_clearance(${candidate},${applicant},'2100-01-01'::timestamptz) AS old_clearance`;
    expect(replay).toEqual({allowed:true,other_wallet:false,old_clearance:false});
    expect(await review(candidate,['Mary Omalley'],[otherIdentity])).toBe(true);
    expect(await review(candidate,['Mary Omalley'],[identity],'b'.repeat(24))).toBe(true);
    expect(await review(address(),['Mary Omalley'])).toBe(true);
    expect(await legacyFileConflict(tx,candidate,[image])).toBe(true); // namesake never clears exact file match
    throw rollback;
  })).rejects.toThrow('rollback fixtures');
});
