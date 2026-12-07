import { beforeAll, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { encodeAddress } from '@polkadot/util-crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { legacyDocumentSetDigest } from '../src/legacy-identity';
import { createSumsub, readSumsubConfig, type SumsubConfig } from '../src/sumsub';

if (!process.env.TEST_DATABASE_URL) throw Error('TEST_DATABASE_URL must point to a disposable test database');
const sql = new SQL(process.env.TEST_DATABASE_URL);
const wallet = () => encodeAddress(randomBytes(32),42);
const key = randomBytes(32), webhookSecret = randomBytes(24).toString('hex');
beforeAll(async () => {
  for (const file of ['gateway/schema/100-subnet.sql','gateway/schema/101-subnet-zdr.sql','provider/schema/103-provider.sql',
    'gateway/schema/104-coldkey-zdr.sql','provider/schema/104-provider-coldkeys.sql','provider/schema/105-sumsub.sql','gateway/schema/106-verified-capacity.sql','provider/schema/107-legacy-identity.sql'])
    await sql.unsafe(readFileSync(resolve(import.meta.dir,'../..',file),'utf8'));
});
async function signed(coldkey:string,name='Alex Example') {
  const id = randomUUID(), agreement = 'Synthetic full ZDR agreement';
  await sql`INSERT INTO provider_applications(id,hotkey,coldkey,status,legal_name,entity,registration_number,address,email,hosting_provider,models,signer_name,signer_title,
    agreement_version,agreement_text,agreement_sha256,signed_at,signed_ip,coldkey_message,coldkey_signature) VALUES(${id},${wallet()},${coldkey},'awaiting_id',${name},'an individual','','Test','a@test.test',
    'Test','Test',${name},'Test','v3',${agreement},encode(sha256(convert_to(${agreement},'UTF8')),'hex'),now(),'127.0.0.1','synthetic','synthetic')`;
  return id;
}
function eventRequest(event:object, rawSig?:string) {
  const body=JSON.stringify(event);
  return new Request('https://portal.test/api/sumsub/webhook',{method:'POST',body,headers:{'x-payload-digest-alg':'HMAC_SHA256_HEX',
    'x-payload-digest':rawSig || createHmac('sha256',webhookSecret).update(body).digest('hex')}});
}
async function fixture(environment:SumsubConfig['environment']='production', coldkey=wallet(), number=randomUUID()) {
  const external = randomUUID(), id=randomBytes(12).toString('hex');
  const config:SumsubConfig={environment,token:environment==='sandbox'?'sbx:example':'prd:example',level:'id-and-liveness',secret:'test',webhookSecret,
    identityKey:key,sandboxColdkeys:new Set([coldkey])};
  const applicant = {id,externalUserId:external,type:'individual',review:{levelName:'id-and-liveness',reviewStatus:'completed',reviewResult:{reviewAnswer:'GREEN'}},
    fixedInfo:{firstName:'Self',lastName:'Entered'}, info:{idDocs:[{number,country:'USA',idDocType:'PASSPORT',firstName:'Alex',lastName:'Example'}]}};
  let duplicateResult:any = {checks:[{answer:'GREEN',similarSearchInfo:{answer:'GREEN',duplicateApplicantHits:[]}}]};
  let calls=0;
  const service=createSumsub(sql,config,'https://provider.test',async (url,init)=>{
    const u=new URL(url), headers=new Headers(init.headers), body=String(init.body || ''); calls++;
    expect(headers.get('x-app-access-sig')).toBe(createHmac('sha256',config.secret).update(headers.get('x-app-access-ts')+init.method!+u.pathname+u.search+body).digest('hex'));
    if (u.pathname.endsWith('/websdkLink')) { expect(JSON.parse(body).userId).toBe(external); return Response.json({url:'https://api.sumsub.com/idensic/l/#/test'}); }
    if (u.pathname.endsWith('/info/idDocs')) {expect(u.searchParams.get('forApprovedImages')).toBe('true'); return Response.json({idDocs:applicant.info.idDocs});}
    return Response.json(u.pathname.includes('/checks/') ? duplicateResult : applicant);
  });
  const event={type:'applicantReviewed',applicantId:id,externalUserId:external,createdAtMs:'2026-11-01 10:11:12.123',sandboxMode:environment==='sandbox'};
  await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey,external_user_id) VALUES(${environment},${coldkey},${external})`;
  return {service,event,coldkey,applicant,calls:()=>calls,duplicates:(d:any)=>{duplicateResult=d;}};
}

test('environment, coldkey session and allowed sandbox accounts bound before issuing a verification link', async () => {
  const vars:Record<string,string>={SUMSUB_ENVIRONMENT:'production',SUMSUB_APP_TOKEN:'sbx:test'};
  expect(()=>readSumsubConfig(k=>vars[k])).toThrow('environment mismatch');
  const f=await fixture('sandbox');
  expect((await f.service.start(f.coldkey)).environment).toBe('sandbox');
  await expect(f.service.start(wallet())).rejects.toThrow('unavailable');
  const live=await fixture();
  await expect(live.service.start(live.coldkey)).rejects.toThrow('Sign the ZDR');
});
test('signed sandbox GREEN cannot give live ZDR, approve an agreement or unlock a direct SQL enable',async () => {
  const f=await fixture('sandbox'); await signed(f.coldkey);
  await expect(f.service.webhook(eventRequest(f.event,'0'.repeat(64)))).rejects.toThrow('signature');
  await expect(f.service.webhook(eventRequest({...f.event,sandboxMode:false}))).rejects.toThrow('environment');
  await f.service.webhook(eventRequest(f.event)); await f.service.webhook(eventRequest(f.event));
  expect(f.calls()).toBe(3); expect((await f.service.status(f.coldkey)).status).toBe('approved');
  expect(await sql`SELECT 1 FROM subnet_zdr_coldkeys WHERE coldkey=${f.coldkey}`).toHaveLength(0);
  expect((await sql`SELECT status FROM provider_applications WHERE coldkey=${f.coldkey}`)[0].status).toBe('awaiting_id');
  await expect((async()=>await sql`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${wallet()},${f.coldkey},true)`)()).rejects.toThrow('Live Sumsub verification');
});
test('production requires fresh green review plus duplicate evidence and a full signed agreement',async()=>{
  const f=await fixture(); await f.service.webhook(eventRequest(f.event));
  expect((await f.service.status(f.coldkey)).status).toBe('review'); await signed(f.coldkey);
  f.duplicates({checks:[]}); const delayed={...f.event,createdAtMs:'2026-11-01 10:12:00.000'};
  await expect(f.service.webhook(eventRequest(delayed))).rejects.toThrow('Verification service unavailable');
  expect((await f.service.status(f.coldkey)).status).toBe('review');
  f.duplicates({checks:[{answer:'GREEN',checkType:'SIMILAR_SEARCH'}]});
  await f.service.webhook(eventRequest(delayed));
  expect((await f.service.status(f.coldkey)).status).toBe('approved');
  await f.service.webhook(eventRequest({...f.event,type:'applicantDeactivated',testMode:true,createdAtMs:'2026-11-01 10:15:00.000'}));
  expect((await f.service.status(f.coldkey)).status).toBe('approved');
  expect((await sql`SELECT status FROM provider_applications WHERE coldkey=${f.coldkey}`)[0].status).toBe('approved');
  await sql`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${wallet()},${f.coldkey},true)`;
  f.applicant.review.reviewResult.reviewAnswer='RED';
  await f.service.webhook(eventRequest({...f.event,createdAtMs:'2026-11-01 10:14:00.000'}));
  expect((await sql`SELECT status FROM subnet_zdr_coldkeys WHERE coldkey=${f.coldkey}`)[0].status).toBe('revoked');
  await f.service.webhook(eventRequest(f.event)); expect((await f.service.status(f.coldkey)).status).toBe('rejected');
});
test('two coldkeys racing with the same identity get one approved claim; the same coldkey cannot swap identities',async()=>{
  const num=randomUUID(), a=await fixture('production',wallet(),num), b=await fixture('production',wallet(),num);
  await Promise.all([signed(a.coldkey),signed(b.coldkey)]);
  await Promise.all([a.service.webhook(eventRequest(a.event)),b.service.webhook(eventRequest(b.event))]);
  const keys=[a.coldkey,b.coldkey]; const approved=await sql`SELECT coldkey FROM subnet_zdr_coldkeys WHERE coldkey=ANY(string_to_array(${keys.join(',')},',')) AND status='verified'`;
  expect(approved).toHaveLength(1); const winner=approved[0].coldkey===a.coldkey?a:b;
  winner.applicant.info.idDocs[0]!.number=randomUUID();
  await winner.service.webhook(eventRequest({...winner.event,createdAtMs:'2026-11-01 10:14:00.000'}));
  expect((await winner.service.status(winner.coldkey)).status).toBe('review');
});
test('reviewer revocation and confirmed ban override positive callbacks and prevent new enrollment',async()=>{
  const f=await fixture(); await signed(f.coldkey);
  await sql`INSERT INTO subnet_zdr_coldkeys(coldkey,status,verification_method,verification_source) VALUES(${f.coldkey},'revoked','manual','reviewer_revoked')`;
  await f.service.webhook(eventRequest(f.event));
  expect((await sql`SELECT status FROM subnet_zdr_coldkeys WHERE coldkey=${f.coldkey}`)[0].status).toBe('revoked');
  await sql`INSERT INTO provider_identity_bans(coldkey,reviewed_by,reason) VALUES(${f.coldkey},'test','confirmed test finding')`;
  await expect(f.service.start(f.coldkey)).rejects.toThrow('cannot start');
});

test('match only approved OCR names, hold a mismatch, then recheck a newly signed correction',async()=>{
  const f=await fixture(); const first=await signed(f.coldkey,'Self Entered');
  await f.service.webhook(eventRequest(f.event));
  expect(await f.service.status(f.coldkey)).toMatchObject({status:'review',reason:'identity_name_mismatch',action:'correct_agreement',application_id:first});
  await expect(f.service.recheck(f.coldkey)).rejects.toThrow('corrected agreement');
  expect(await sql`SELECT 1 FROM subnet_zdr_coldkeys WHERE coldkey=${f.coldkey}`).toHaveLength(0);
  await sql`UPDATE provider_applications SET status='withdrawn' WHERE id=${first}`;
  const corrected=await signed(f.coldkey,'EXAMPLE, Álex');
  expect((await f.service.status(f.coldkey)).action).toBe('recheck');
  expect((await f.service.recheck(f.coldkey)).status).toBe('approved');
  expect((await sql`SELECT reviewed_agreement_id FROM provider_sumsub_enrollments WHERE environment='production' AND coldkey=${f.coldkey}`)[0].reviewed_agreement_id).toBe(corrected);
});
test('sandbox agreement mismatch is visible without permission to replace an agreement',async()=>{
  const f=await fixture('sandbox'); await signed(f.coldkey,'Other Person'); await f.service.webhook(eventRequest(f.event));
  expect(await f.service.status(f.coldkey)).toMatchObject({status:'review',reason:'identity_name_mismatch',action:null,application_id:null});
  await expect(f.service.recheck(f.coldkey)).rejects.toThrow('unavailable');
});

test('redelivery for a reviewed namesake reruns vendor checks; duplicate events otherwise remain idempotent',async()=>{
  const legacyWallet=wallet(), surname='Namesake'+randomBytes(4).toString('hex').replace(/\d/g,'a');
  const name='Alex '+surname, num=randomUUID(), legacyId=await signed(legacyWallet,name);
  await sql`UPDATE provider_applications SET status='approved',reviewed_by='manual',reviewed_at=now() WHERE id=${legacyId}`;
  await sql`INSERT INTO provider_legacy_identity_refs(application_id,coldkey) VALUES(${legacyId},${legacyWallet})`;
  const f=await fixture('production',wallet(),num);
  f.applicant.info.idDocs[0]!.lastName=surname; await signed(f.coldkey,name);
  await f.service.webhook(eventRequest(f.event));
  expect(await f.service.status(f.coldkey)).toMatchObject({reason:'legacy_identity_review',action:null});
  const originalCalls=f.calls(); await f.service.webhook(eventRequest(f.event)); expect(f.calls()).toBe(originalCalls);
  const docKey=createHmac('sha256',key).update(JSON.stringify(['sn132-doc-v1','production','USA','PASSPORT',num.replaceAll('-','').toUpperCase()])).digest('hex');
  await sql`INSERT INTO provider_legacy_namesake_decisions(application_id,coldkey,applicant_id,document_set_digest,reviewed_by,evidence_reference)
    VALUES(${legacyId},${f.coldkey},${f.event.applicantId},${legacyDocumentSetDigest([docKey])},'test','test review')`;
  await f.service.webhook(eventRequest(f.event));
  expect(f.calls()).toBeGreaterThan(originalCalls); expect((await f.service.status(f.coldkey)).status).toBe('approved');
  const accepted=f.calls(); await f.service.webhook(eventRequest(f.event)); expect(f.calls()).toBe(accepted);
});
