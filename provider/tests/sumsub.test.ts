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
  const db = await sql.reserve();
  try { for (const file of ['gateway/schema/100-subnet.sql','gateway/schema/101-subnet-zdr.sql','provider/schema/103-provider.sql',
    'gateway/schema/104-coldkey-zdr.sql','provider/schema/104-provider-coldkeys.sql','provider/schema/105-sumsub.sql','gateway/schema/106-verified-capacity.sql','provider/schema/107-legacy-identity.sql','provider/schema/108-kyc-sessions.sql','provider/schema/110-kyc-handoffs.sql','provider/schema/111-fraud-events.sql','provider/schema/113-manual-zdr.sql'])
    await db.unsafe(readFileSync(resolve(import.meta.dir,'../..',file),'utf8'));
  } finally { db.release(); }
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
  const applicant = {id,externalUserId:external,ipCountry:'USA',riskLabels:{device:[] as string[]},type:'individual',review:{levelName:'id-and-liveness',reviewStatus:'completed',reviewResult:{reviewAnswer:'GREEN'}},
    fixedInfo:{firstName:'Self',lastName:'Entered'}, info:{idDocs:[{number,country:'USA',idDocType:'PASSPORT',firstName:'Alex',lastName:'Example'}]}};
  let previous:any;
  let duplicateResult:any = {checks:[{answer:'GREEN',similarSearchInfo:{answer:'GREEN',duplicateApplicantHits:[]}}]};
  let calls=0;
  const service=createSumsub(sql,config,async (url,init)=>{
    const u=new URL(url), headers=new Headers(init.headers), body=String(init.body || ''); calls++;
    expect(headers.get('x-app-access-sig')).toBe(createHmac('sha256',config.secret).update(headers.get('x-app-access-ts')+init.method!+u.pathname+u.search+body).digest('hex'));
    if (u.pathname === '/resources/accessTokens/sdk') {
      expect(init.method).toBe('POST');
      expect(JSON.parse(body)).toEqual({userId:external,levelName:config.level,ttlInSecs:300});
      return Response.json({token:'synthetic-sdk-token',userId:external});
    }
    if (previous && u.pathname.includes('/'+previous.id+'/')) return Response.json(u.pathname.endsWith('/info/idDocs')?previous.info:previous);
    if (u.pathname.endsWith('/info/idDocs')) {expect(u.searchParams.get('forApprovedImages')).toBe('true'); return Response.json({idDocs:applicant.info.idDocs});}
    return Response.json(u.pathname.includes('/checks/') ? duplicateResult : applicant);
  });
  const event={type:'applicantReviewed',applicantId:id,externalUserId:external,createdAtMs:'2026-11-01 10:11:12.123',sandboxMode:environment==='sandbox'};
  await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey,external_user_id) VALUES(${environment},${coldkey},${external})`;
  await sql`INSERT INTO provider_kyc_attempts(id,environment,coldkey,session_binding,expires_at,country)
    VALUES(${external},${environment},${coldkey},${'0'.repeat(64)},now()+interval '30 minutes','US')`;
  const activate = () => sql.begin(tx=>service.activate(tx,coldkey));
  return {service,event,activate,coldkey,applicant,prior:(p:any)=>{previous=p;},calls:()=>calls,duplicates:(d:any)=>{duplicateResult=d;}};
}

test('environment, coldkey session and allowed sandbox accounts bound before issuing an embedded SDK token', async () => {
  const vars:Record<string,string>={SUMSUB_ENVIRONMENT:'production',SUMSUB_APP_TOKEN:'sbx:test'};
  expect(()=>readSumsubConfig(k=>vars[k])).toThrow('environment mismatch');
  const f=await fixture('sandbox');
  expect(await f.service.start(f.coldkey,f.event.externalUserId)).toEqual({token:'synthetic-sdk-token',environment:'sandbox'});
  await expect(f.service.start(wallet(),randomUUID())).rejects.toThrow('unavailable');
  const live=await fixture();
  await expect(live.service.start(live.coldkey,live.event.externalUserId)).rejects.toThrow('Sign the ZDR');
});
test('signed sandbox GREEN cannot give live ZDR, approve an agreement or unlock a direct SQL enable',async () => {
  const f=await fixture('sandbox'); await signed(f.coldkey);
  await expect(f.service.webhook(eventRequest(f.event,'0'.repeat(64)))).rejects.toThrow('signature');
  await expect(f.service.webhook(eventRequest({...f.event,sandboxMode:false}))).rejects.toThrow('environment');
  await f.service.webhook(eventRequest(f.event)); await f.service.webhook(eventRequest(f.event));
  expect(f.calls()).toBe(3); expect((await f.service.status(f.coldkey)).action).toBe('activate'); await f.activate();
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
  const latest=await sql`SELECT event_type,session_id,client_ip,user_agent,device_id,risk_labels FROM public.kitani_fraud_events
    WHERE coldkey=${f.coldkey} ORDER BY id DESC LIMIT 1`;
  expect(latest[0]).toMatchObject({event_type:'kyc_review_completed',client_ip:null,user_agent:null,device_id:null,risk_labels:['awaiting_activation']});
  await f.service.webhook(eventRequest(delayed));
  const [count]=await sql`SELECT count(*)::int AS n FROM public.kitani_fraud_events WHERE coldkey=${f.coldkey} AND 'awaiting_activation'=ANY(risk_labels)`;
  expect(count.n).toBe(1);
  expect((await f.service.status(f.coldkey)).action).toBe('activate');
  expect(await sql`SELECT 1 FROM subnet_zdr_coldkeys WHERE coldkey=${f.coldkey}`).toHaveLength(0);
  await f.activate();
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
  const activations = await Promise.allSettled([a.activate(),b.activate()]);
  expect(activations.filter(a=>a.status==='fulfilled')).toHaveLength(1);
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
  await expect(f.service.start(f.coldkey,f.event.externalUserId)).rejects.toThrow('cannot start');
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
  expect((await f.service.recheck(f.coldkey)).action).toBe('activate');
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
  expect(f.calls()).toBeGreaterThan(originalCalls); expect((await f.service.status(f.coldkey)).action).toBe('activate');
  const accepted=f.calls(); await f.service.webhook(eventRequest(f.event)); expect(f.calls()).toBe(accepted);
});

test('signed GREEN cannot override handoff signals or reuse a legacy hosted session',async()=>{
  for (const [label,reason] of [
    ['thirdPartyLinkAccess','external_link_review'],['riskySessionContinuation','session_continuation_review'],
    ['distantIpLocations','distant_locations_review'],
  ]) {
    const f=await fixture(); await signed(f.coldkey); f.applicant.riskLabels.device=[label];
    await f.service.webhook(eventRequest(f.event));
    expect(await f.service.status(f.coldkey)).toMatchObject({status:'review',reason,action:null});
    f.applicant.riskLabels.device=[];
    await f.service.webhook(eventRequest({...f.event,createdAtMs:'2026-11-02 11:00:00'}));
    await expect(f.activate()).rejects.toThrow('ready');
  }
  const f=await fixture(); await signed(f.coldkey); await sql`DELETE FROM provider_kyc_attempts WHERE id=${f.event.externalUserId}`;
  await f.service.webhook(eventRequest(f.event));
  expect(await f.service.status(f.coldkey)).toMatchObject({status:'review',reason:'unbound_verification'});
});
test('unavailable device evidence cannot grant, country change and VPN alone permit activation',async()=>{
  const f=await fixture(); await signed(f.coldkey); f.applicant.riskLabels.device=null as any;
  await expect(f.service.webhook(eventRequest(f.event))).rejects.toThrow('Verification service unavailable');
  expect(await f.service.status(f.coldkey)).toMatchObject({status:'review',reason:'risk_evidence_unavailable'});
  f.applicant.riskLabels.device=['vpnUsage']; f.applicant.ipCountry='CAN';
  await f.service.webhook(eventRequest(f.event));
  expect((await f.service.status(f.coldkey)).action).toBe('activate');
  const [row]=await sql`SELECT applicant_ip_country,country_comparison FROM provider_kyc_attempts WHERE id=${f.event.externalUserId}`;
  expect(row).toMatchObject({applicant_ip_country:'CA',country_comparison:'different'});
  await f.activate(); await expect(f.activate()).rejects.toThrow('ready');
});

test('two independent strong indicators are held while VPN and hosting alone are contextual',async()=>{
  const f=await fixture(); await signed(f.coldkey);
  Object.assign(f.applicant.riskLabels,{device:['vpnUsage'],deviceCheck:['badBot'],crossCheck:['strongLinkToFraudulentApplicants']});
  await f.service.webhook(eventRequest(f.event));
  expect(await f.service.status(f.coldkey)).toMatchObject({status:'review',reason:'multiple_risk_signals_review',action:null});
  const other=await fixture(); await signed(other.coldkey);
  other.applicant.riskLabels.device=['vpnUsage','proxyUsage','hostingProviderUsage'];
  await other.service.webhook(eventRequest(other.event));
  expect((await other.service.status(other.coldkey)).action).toBe('activate');
});
test('a code-confirmed mobile verification can explain a different profile IP country',async()=>{
  const f=await fixture(); await signed(f.coldkey);
  f.applicant.ipCountry='CAN';
  f.applicant.riskLabels.device=['thirdPartyLinkAccess','distantIpLocations'];
  await sql`INSERT INTO provider_kyc_handoffs(attempt_id,qr_digest,desktop_session_digest,mobile_country,claimed_at,approved_at,token_count,last_token_at)
    VALUES(${f.event.externalUserId},${randomUUID()},${randomUUID()},'CA','2026-11-01 10:00Z','2026-11-01 10:01Z',1,'2026-11-01 10:02Z')`;
  await f.service.webhook(eventRequest(f.event));
  const [row]=await sql`SELECT country_comparison FROM provider_kyc_attempts WHERE id=${f.event.externalUserId}`;
  expect(row.country_comparison).toBe('matched');
  expect((await f.service.status(f.coldkey)).action).toBe('activate');
  f.duplicates({checks:[{answer:'GREEN',similarSearchInfo:{answer:'GREEN',duplicateApplicantHits:[{applicantId:'other'}]}}]});
  await f.service.webhook(eventRequest({...f.event,createdAtMs:'2026-11-02 12:00:00'}));
  expect((await sql`SELECT reason FROM provider_sumsub_enrollments WHERE external_user_id=${f.event.externalUserId}`)[0].reason).toBe('duplicate_check_requires_review');
});
test('a delayed signed event for a replaced attempt cannot decide a new enrollment',async()=>{
  const f=await fixture(); await signed(f.coldkey);
  const next=randomUUID();
  await sql`UPDATE provider_sumsub_enrollments SET external_user_id=${next} WHERE external_user_id=${f.event.externalUserId}`;
  await sql`UPDATE provider_kyc_attempts SET id=${next} WHERE id=${f.event.externalUserId}`;
  await f.service.webhook(eventRequest(f.event));
  expect(f.calls()).toBe(0);
  expect(await f.service.status(f.coldkey)).toMatchObject({status:'pending',action:null});
  await expect(f.activate()).rejects.toThrow('ready');
});
test('blocked post-verification session cannot clear itself by webhook redelivery or agreement correction',async()=>{
  const f=await fixture(); await signed(f.coldkey); await f.service.webhook(eventRequest(f.event)); await f.activate();
  await sql`UPDATE provider_sumsub_enrollments SET status='review',reason='session_reverification_required' WHERE external_user_id=${f.event.externalUserId}`;
  await sql`UPDATE subnet_zdr_coldkeys SET status='revoked',verification_source='sumsub:review' WHERE coldkey=${f.coldkey}`;
  await signed(f.coldkey);
  await f.service.webhook(eventRequest({...f.event,type:'applicantPending',createdAtMs:'2026-11-03 10:00:00'}));
  await f.service.webhook(eventRequest({...f.event,createdAtMs:'2026-11-03 10:02:00'}));
  expect(await f.service.status(f.coldkey)).toMatchObject({status:'review',reason:'session_reverification_required',action:null});
  await expect(f.service.recheck(f.coldkey)).rejects.toThrow('corrected agreement');
  await expect(f.activate()).rejects.toThrow('ready');
  const [row]=await sql`SELECT status FROM subnet_zdr_coldkeys WHERE coldkey=${f.coldkey}`;
  expect(row.status).toBe('revoked');
});

test('timestamped applicant risk snapshots may omit empty device groups and use their own attempt ID',async()=>{
  const f=await fixture(); await signed(f.coldkey);
  const attemptId=randomUUID();
  Object.assign(f.applicant.review,{attemptId:randomUUID()});
  Object.assign(f.applicant,{riskLabels:{attemptId,createdAt:'2026-11-01 10:11:12'}});
  await f.service.webhook(eventRequest(f.event));
  expect(await f.service.status(f.coldkey)).toMatchObject({reason:'awaiting_activation',action:'activate'});
  Object.assign(f.applicant,{riskLabels:{attemptId,createdAt:'malformed'}});
  await expect(f.service.webhook(eventRequest({...f.event,createdAtMs:'2026-11-03 10:00:00'}))).rejects.toThrow('Verification service unavailable');
  expect(await f.service.status(f.coldkey)).toMatchObject({reason:'risk_evidence_unavailable',action:null});
});
test('network-context labels are recorded but cannot create a hold with a country change alone',async()=>{
  const f=await fixture(); await signed(f.coldkey); f.applicant.ipCountry='CAN';
  f.applicant.riskLabels.device=['vpnUsage','proxyUsage','hostingProviderUsage','madeUpProxy'];
  await f.service.webhook(eventRequest(f.event));
  expect((await f.service.status(f.coldkey)).action).toBe('activate');
  const [row]=await sql`SELECT country_comparison,network_risk_labels,risk_observed_at FROM provider_kyc_attempts WHERE id=${f.event.externalUserId}`;
  expect(row.country_comparison).toBe('different');
  expect(row.network_risk_labels).toEqual(['vpnUsage','proxyUsage','hostingProviderUsage']);
  expect(row.risk_observed_at).toBeTruthy();
});
test('a country mismatch across all approved sessions combines only with independent strong evidence',async()=>{
  for (const [mobileCountry,expectedComparison,expectedReason] of [
    ['GB','different','multiple_risk_signals_review'],['CA','matched','awaiting_activation'],[null,'unavailable','awaiting_activation'],
  ] as const) {
    const f=await fixture(); await signed(f.coldkey); f.applicant.ipCountry='CAN';
    Object.assign(f.applicant.riskLabels,{deviceCheck:['antiDetectBrowser']});
    await sql`INSERT INTO provider_kyc_handoffs(attempt_id,qr_digest,desktop_session_digest,mobile_country,claimed_at,approved_at,token_count,last_token_at)
      VALUES(${f.event.externalUserId},${randomUUID()},${randomUUID()},${mobileCountry},'2026-11-01 10:00Z','2026-11-01 10:01Z',1,'2026-11-01 10:02Z')`;
    await f.service.webhook(eventRequest(f.event));
    expect((await f.service.status(f.coldkey)).reason).toBe(expectedReason);
    const [row]=await sql`SELECT country_comparison,network_risk_labels FROM provider_kyc_attempts WHERE id=${f.event.externalUserId}`;
    expect(row.country_comparison).toBe(expectedComparison);
    expect(row.network_risk_labels).toEqual([]);
  }
});

test('only the exact forced prior approval can clear a self-match after a fresh GREEN',async()=>{
  for(const scenario of ['clean','name','coldkey','signal','extra_hit','red','cleared_hit','cleared_name','cleared_signals','malformed_risk','unknown_risk','incomplete_check','future_flagged','unrelated_batch']){
    const f=await fixture(); await signed(f.coldkey);
    Object.assign(f.applicant.info.idDocs[0]!,{dob:'1990-01-01'});
    const old=structuredClone(f.applicant);old.id=randomBytes(12).toString('hex');old.externalUserId=randomUUID();
    if(['name','cleared_name'].includes(scenario))old.info.idDocs[0]!.firstName='Other';
    if(['signal','cleared_signals'].includes(scenario))f.applicant.riskLabels.device=['multipleDevices'];
    if(scenario==='red')f.applicant.review.reviewResult.reviewAnswer='RED';
    if(scenario==='malformed_risk') Object.assign(f.applicant.riskLabels,{crossCheck:'damaged'});
    if(scenario==='unknown_risk') Object.assign(f.applicant.riskLabels,{newCategory:{signal:true}});
    f.prior(old);
    const hits=[{applicantId:old.id}];if(scenario==='extra_hit')hits.push({applicantId:randomBytes(12).toString('hex')});
    f.duplicates({checks:[{answer:'RED',similarSearchInfo:{answer:'RED',duplicateApplicantHits:hits}}]});
    if(scenario.startsWith('cleared_')) f.duplicates({checks:[{answer:'GREEN',checkType:'SIMILAR_SEARCH'}]});
    if(scenario==='incomplete_check') f.duplicates({checks:[{similarSearchInfo:{duplicateApplicantHits:hits}}]});
    const record={batch:scenario==='future_flagged'||scenario==='unrelated_batch'?'future-batch':'zdr-reverification-20261209-26',
      reason:scenario==='future_flagged'?'flagged_identity_reverification':undefined,coldkey:f.coldkey,priorEnrollment:{coldkey:scenario==='coldkey'?wallet():f.coldkey,applicant_id:old.id,
      external_user_id:old.externalUserId,status:'approved',reason:'review_green'},priorGrant:{status:'verified',verification_source:'sumsub:production'}};
    await sql`INSERT INTO provider_audit(actor,action,at,detail) VALUES('reviewer','requested_reverification',now()-interval '1 minute',${JSON.stringify(record)})`;
    const decision=f.service.webhook(eventRequest(f.event));
    if(scenario==='malformed_risk')await expect(decision).rejects.toThrow('Verification service unavailable');
    else await decision;
    expect((await f.service.status(f.coldkey)).action==='activate').toBe(['clean','cleared_hit','future_flagged'].includes(scenario));
  }
});

test('owner status directs actionable reviews to support and preserves other next steps',async()=>{
  const f=await fixture();
  for (const [status,reason,expected] of [
    ['review','external_link_review',true],['review','duplicate_check_requires_review',true],['rejected','review_red',true],
    ['pending','review_in_progress',false],['review','awaiting_activation',false],['review','operator_requested_reverification',false],
    ['retry','review_red',false],['review','risk_evidence_unavailable',false],['approved','review_green',false],
  ] as const) {
    await sql`UPDATE provider_sumsub_enrollments SET status=${status},reason=${reason} WHERE external_user_id=${f.event.externalUserId}`;
    expect((await f.service.status(f.coldkey)).support_review_required).toBe(expected);
  }
});

test('single-field Vietnamese license requires a complete corrected agreement and still requires activation',async()=>{
  const f=await fixture();
  const doc:any=f.applicant.info.idDocs[0];
  delete doc.lastName;
  Object.assign(doc,{country:'VNM',idDocType:'DRIVERS',firstName:'TRẦN MINH AN',firstNameEn:'TRAN MINH AN'});
  const first=await signed(f.coldkey,'Tran An');
  await f.service.webhook(eventRequest(f.event));
  expect(await f.service.status(f.coldkey)).toMatchObject({reason:'identity_name_mismatch',action:'correct_agreement'});
  await sql`UPDATE provider_applications SET status='withdrawn' WHERE id=${first}`;
  await signed(f.coldkey,'Tran Minh An');
  expect((await f.service.recheck(f.coldkey)).action).toBe('activate');
});

test('review of a single-field Indian ID is scoped, enforces duplicate checks and requires activation',async()=>{
  for(const mode of ['bound','unbound','duplicate']){
    const f=await fixture(),id=await signed(f.coldkey,'Asha Singh');
    const doc:any=f.applicant.info.idDocs[0];
    delete doc.lastName;
    Object.assign(doc,{country:'IND',idDocType:'ID_CARD',firstName:'Asha Singh'});
    if(mode==='unbound') await sql`DELETE FROM provider_kyc_attempts WHERE coldkey=${f.coldkey}`;
    await f.service.webhook(eventRequest(f.event));
    expect((await f.service.status(f.coldkey)).reason).toBe('identity_name_unavailable');
    doc.firstNameEn='ASHA SINGH';
    if(mode==='duplicate') f.duplicates({checks:[{answer:'RED'}]});
    await expect(f.service.reviewName(f.coldkey,f.applicant.id,randomUUID())).rejects.toThrow('changed');
    const result=await f.service.reviewName(f.coldkey,f.applicant.id,id);
    expect(result.action).toBe(mode==='bound'?'activate':mode==='unbound'?'restart':null);
    expect(await sql`SELECT 1 FROM subnet_zdr_coldkeys WHERE coldkey=${f.coldkey}`).toHaveLength(0);
    await expect(f.service.reviewName(f.coldkey,f.applicant.id,id)).rejects.toThrow('changed');
  }
});
