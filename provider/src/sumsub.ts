import { fraudEvent } from './fraud-events';
import { compareIpCountries } from './ip-country';
import type { SQL } from 'bun';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { signedSumsubRequest } from './sumsub-request';
import { approvedLegacyFileHashes } from './legacy-document-files';
import { legacyIdentityReview, legacyFileEvidenceExists, legacyFileConflict } from './legacy-identity';
import { namesOnApprovedDocument, signerMismatch, type AgreementSigner } from './identity-name';
import { HttpError, signedOperatorAgreement } from './operator';

type Environment = 'sandbox' | 'production';
type Status = 'pending' | 'approved' | 'retry' | 'review' | 'rejected';
export interface SumsubConfig {
  environment: Environment; level: string; token: string; secret: string;
  webhookSecret: string; identityKey: Buffer; sandboxColdkeys: ReadonlySet<string>;
}
export function readSumsubConfig(get: (name: string) => string | undefined): SumsubConfig | undefined {
  const environment = get('SUMSUB_ENVIRONMENT');
  if (!environment || environment === 'off') return undefined;
  if (environment !== 'sandbox' && environment !== 'production') throw Error('Invalid SUMSUB_ENVIRONMENT');
  const required = (name: string) => { const value = get(name); if (!value) throw Error(`Missing ${name}`); return value; };
  const token = required('SUMSUB_APP_TOKEN');
  if (!token.startsWith(environment === 'sandbox' ? 'sbx:' : 'prd:')) throw Error('Sumsub token environment mismatch');
  const key = required('SUMSUB_IDENTITY_KEY');
  if (!/^[0-9a-f]{64}$/i.test(key)) throw Error('SUMSUB_IDENTITY_KEY must be 32 bytes encoded as hex');
  const secret = required('SUMSUB_SECRET_KEY'), webhookSecret = required('SUMSUB_WEBHOOK_SECRET');
  if (webhookSecret.length < 16 || secret === webhookSecret) throw Error('Use an independent Sumsub webhook secret');
  return {environment, token, level:required('SUMSUB_LEVEL_NAME'), secret, webhookSecret,
    identityKey:Buffer.from(key,'hex'), sandboxColdkeys:new Set((get('SUMSUB_SANDBOX_COLDKEYS') || '').split(',').map(k=>k.trim()).filter(Boolean))};
}

type Requester = (url: string, init: RequestInit) => Promise<Response>;
function upstream() { return new HttpError(503,'Verification service unavailable. Please try again shortly.'); }
export function sumsubClient(config: SumsubConfig, request: Requester = fetch) {
  async function api(method: 'GET' | 'POST', path: string, payload?: object) {
    const response = await signedSumsubRequest(config,request,method,path,payload ? JSON.stringify(payload) : '');
    return response.json().catch(() => { throw upstream(); });
  }
  return {
    async token(id: string) {
      const response = await api('POST','/resources/accessTokens/sdk',{userId:id,levelName:config.level,ttlInSecs:300});
      if (response.userId !== id || typeof response.token !== 'string' || !response.token) throw upstream();
      return response.token;
    },
    applicant:(id:string) => api('GET','/resources/applicants/'+encodeURIComponent(id)+'/one'),
    approvedDocs:(id:string) => api('GET','/resources/applicants/'+encodeURIComponent(id)+'/info/idDocs?forApprovedImages=true'),
    duplicates:(id:string) => api('GET','/resources/checks/latest?'+new URLSearchParams({type:'SIMILAR_SEARCH',applicantId:id})),
  };
}

const supportedEvents = new Set(['applicantCreated','applicantReviewed','applicantPending','applicantOnHold','applicantReset',
  'applicantPersonalInfoChanged','applicantLevelChanged','applicantDeactivated','applicantActivated','applicantDeleted','applicantPersonalDataDeleted']);
const erasedEvents = new Set(['applicantDeleted','applicantPersonalDataDeleted','applicantDeactivated']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function eventBody(r: Request, secret: string) {
  const signature = r.headers.get('x-payload-digest') || '';
  if (r.headers.get('x-payload-digest-alg') !== 'HMAC_SHA256_HEX' || !/^[0-9a-f]{64}$/i.test(signature)) throw new HttpError(403,'Invalid webhook signature.');
  if (Number(r.headers.get('content-length')) > 65536) throw new HttpError(413,'Payload too large.');
  const reader = r.body?.getReader(), chunks: Uint8Array[] = []; let length = 0;
  if (!reader) throw new HttpError(400,'Empty event.');
  while (true) {
    const next = await reader.read(); if (next.done) break;
    length += next.value.length;
    if (length > 65536) { await reader.cancel(); throw new HttpError(413,'Payload too large.'); }
    chunks.push(next.value);
  }
  const raw = Buffer.concat(chunks);
  if (!timingSafeEqual(createHmac('sha256',secret).update(raw).digest(), Buffer.from(signature,'hex'))) throw new HttpError(403,'Invalid webhook signature.');
  let event; try { event = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400,'Invalid event.'); }
  return {event,digest:createHash('sha256').update(raw).digest('hex')};
}
interface Decision { status: Status; reason: string; digests?: string[]; names?: string[]; risk?: ProfileRisk }
const hold = (reason:string): Decision => ({status:'review',reason});
const supportReviewReasons = new Set(['external_link_review','session_continuation_review','distant_locations_review',
  'multiple_risk_signals_review','session_reverification_required','duplicate_check_requires_review','identity_conflict','legacy_identity_review']);
const routingHolds = new Set(['operator_requested_reverification','external_link_review','session_continuation_review','distant_locations_review','multiple_risk_signals_review','session_reverification_required']);
interface ProfileRisk {advisories:string[]; country:unknown; network:string[]|null; strongSignals:number; holdReason:string|null}
const networkIndicators = ['vpnUsage','proxyUsage','hostingProviderUsage','torUsage','relayUsage','mediumChanceResidentialProxy','highChanceResidentialProxy'];
function profileRisk(labels:any,country:unknown,paired:boolean):ProfileRisk {
  const unavailable={advisories:[],country,network:null,strongSignals:0,holdReason:'risk_evidence_unavailable'};
  if (!labels || typeof labels!=='object' || Array.isArray(labels)) return unavailable;
  // Sumsub omits empty label groups in a timestamped risk snapshot. Without
  // the snapshot we cannot distinguish omitted data from no labels reported.
  if (labels.device===undefined && !(typeof labels.attemptId==='string' && labels.attemptId &&
      typeof labels.createdAt==='string' && Number.isFinite(Date.parse(labels.createdAt)))) return unavailable;
  const codes = new Set<string>();
  for (const group of ['device','deviceCheck','crossCheck','selfie']) {
    const values = labels[group];
    if (values===undefined) continue;
    if (!Array.isArray(values) || values.length>128 || !values.every(v=>typeof v==='string')) return unavailable;
    for (const value of values) codes.add(value);
  }
  const signals=[
    ['badBot','antiDetectBrowser','tampering'],
    ['strongLinkToFraudulentApplicants','strongLinkToFraudulentApplicant','manyApplicantsSameDevice'],
    ['thirdPartyInvolved','virtualCameraPresent','sameFaceWithDifferentData'],
  ];
  // Correlated labels in the same family contribute one independent signal.
  const strongSignals=signals.filter(group=>group.some(code=>codes.has(code))).length;
  let holdReason=null;
  const advisories:string[]=[];
  if (codes.has('riskySessionContinuation')) holdReason='session_continuation_review';
  else if (strongSignals>=2) holdReason='multiple_risk_signals_review';
  for (const [label,reason] of [['thirdPartyLinkAccess','external_link_review'],['distantIpLocations','distant_locations_review']]) {
    if (!codes.has(label)) continue;
    if (paired) advisories.push(label==='thirdPartyLinkAccess'?'paired_external_link':'paired_distant_locations');
    else holdReason ??= reason;
  }
  return {advisories,country,network:networkIndicators.filter(code=>codes.has(code)),strongSignals,holdReason};
}
function documentDigests(documents: any[], config: SumsubConfig): string[] {
  if (!Array.isArray(documents) || documents.length > 20) return [];
  const digests = new Set<string>();
  for (const doc of documents) {
    if (!doc || !['PASSPORT','ID_CARD','DRIVERS','RESIDENCE_PERMIT'].includes(doc.idDocType) || !/^[A-Z]{3}$/.test(doc.country) || typeof doc.number !== 'string') continue;
    const number = doc.number.normalize('NFKC').toUpperCase().replace(/[\s-]/gu,'');
    if (number.length < 3 || number.length > 64) continue;
    digests.add(createHmac('sha256',config.identityKey).update(JSON.stringify(['sn132-doc-v1',config.environment,doc.country,doc.idDocType,number])).digest('hex'));
  }
  return [...digests].sort();
}
async function currentAgreement(tx:SQL,coldkey:string): Promise<(AgreementSigner & {application_id:string}) | undefined> {
  const [row] = await tx`SELECT s.application_id,a.signer_name,a.legal_name,a.entity FROM subnet_signed_operator_agreements s
    JOIN provider_applications a ON a.id=s.application_id WHERE s.coldkey=${coldkey}
    ORDER BY s.signed_at DESC,s.application_id DESC LIMIT 1`;
  return row;
}
// An upstream reviewer must already have approved this retry. Only the exact
// prior applicant recorded when Kitani withdrew this coldkey's approval may match.
async function compatibleIdentity(tx: SQL, coldkey: string, attempt: string, hits: any[] | null, documents: any[],
  client: ReturnType<typeof sumsubClient>, labels: any): Promise<boolean> {
  // Null means Sumsub returned a clean similar-search result. A forced retry
  // still has to establish identity continuity if the reviewer cleared the hit.
  if (hits && hits.length!==1) return false;
  const [audit]=await tx`SELECT a.detail FROM provider_audit a JOIN provider_kyc_attempts t
    ON t.id=${attempt} AND t.environment='production' AND t.coldkey=${coldkey}
    WHERE a.action='requested_reverification' AND a.at<=t.created_at AND a.detail LIKE ${'%'+coldkey+'%'}
    ORDER BY a.at DESC,a.id DESC LIMIT 1`;
  if (!audit) return hits===null;
  let record;
  try { record=JSON.parse(audit.detail); } catch { return false; }
  const prior=record?.priorEnrollment;
  const id=prior?.applicant_id;
  if (record?.batch!=='zdr-reverification-20261209-26' && record?.reason!=='flagged_identity_reverification') return false;
  if (!labels || !Object.entries(labels).every(([key,value]) =>
    key==='createdAt' || key==='attemptId' || (Array.isArray(value) && value.length===0))) return false;
  if (!/^[a-z0-9]{24}$/.test(id ?? '') || (hits && hits[0]?.applicantId!==id) ||
    record.coldkey!==coldkey || prior.coldkey!==coldkey ||
    prior?.status!=='approved' || prior?.reason!=='review_green' || record.priorGrant?.status!=='verified' ||
    record.priorGrant.verification_source!=='sumsub:production') return false;
  const old=await client.applicant(id);
  if (old?.id!==id || old.externalUserId===attempt || old.externalUserId!==prior.external_user_id || old.type!=='individual' || old.deleted ||
    old.review?.reviewStatus!=='completed' || old.review?.reviewResult?.reviewAnswer!=='GREEN') return false;
  const previous=(await client.approvedDocs(id))?.idDocs;
  if (!Array.isArray(previous) || previous.length!==1 || documents.length!==1) return false;
  const fields=['country','idDocType','number','dob','firstName','lastName'];
  return fields.every(f=>typeof documents[0][f]==='string' && documents[0][f].trim() && documents[0][f]===previous[0]?.[f]) &&
    (documents[0].middleName??'')===(previous[0]?.middleName??'');
}
async function decision(config: SumsubConfig, client: ReturnType<typeof sumsubClient>, id:string, externalId:string, paired:boolean, tx:SQL, coldkey:string, agreement?:AgreementSigner): Promise<Decision> {
  const applicant = await client.applicant(id);
  if (applicant?.id !== id || applicant.externalUserId !== externalId || applicant.type !== 'individual' || applicant.deleted === true || applicant.review?.levelName !== config.level) return hold('applicant_mismatch');
  const review = applicant.review;
  if (review.reviewStatus !== 'completed') return {status:review.reviewStatus === 'onHold' ? 'review':'pending',reason:'review_in_progress'};
  if (review.reviewResult?.reviewAnswer === 'RED') return {status:review.reviewResult.reviewRejectType === 'RETRY' ? 'retry':'rejected',reason:'review_red'};
  if (review.reviewResult?.reviewAnswer !== 'GREEN') return hold('review_incomplete');
  if (!agreement && config.environment==='production') return hold('agreement_required');
  // Risk labels are a separate field on the signed API profile. A GREEN review
  // and the rejection labels in its webhook do not establish device risk.
  const risk = profileRisk(applicant.riskLabels,applicant.ipCountry,paired);
  if (risk.holdReason) return {...hold(risk.holdReason),risk};
  return {...await documentDecision(config,client,id,agreement, (hits,docs)=>config.environment==='production' ? compatibleIdentity(tx,coldkey,externalId,hits,docs,client,applicant.riskLabels) : Promise.resolve(hits===null)),risk};
}
async function documentDecision(config:SumsubConfig,client:ReturnType<typeof sumsubClient>,id:string,agreement:AgreementSigner|undefined,priorMatch:(hits:any[]|null,docs:any[])=>Promise<boolean>):Promise<Decision> {
  const approved = await client.approvedDocs(id);
  if (!Array.isArray(approved?.idDocs) || approved.idDocs.length > 20) return hold('missing_verified_document');
  const documents=approved.idDocs.filter((d:any)=>d && ['PASSPORT','ID_CARD','DRIVERS','RESIDENCE_PERMIT'].includes(d.idDocType));
  if (!documents.length) return hold('missing_verified_document');
  const names: string[] = [];
  for (const document of documents) {
    if (agreement) {
      const mismatch=signerMismatch(agreement,document);
      if (mismatch) return hold(mismatch);
    }
    names.push(...namesOnApprovedDocument(document));
  }
  const digests = documentDigests(documents,config);
  if (!digests.length) return hold('missing_verified_document');
  const result = await client.duplicates(id), checks = result?.checks;
  if (!Array.isArray(checks) || !checks.length) return hold('duplicate_check_pending');
  const clean = checks.every(check => {
    const detail = check?.similarSearchInfo, hits = detail?.duplicateApplicantHits;
    return check?.answer === 'GREEN' && (!check.checkType || check.checkType === 'SIMILAR_SEARCH')
      && (!detail?.answer || detail.answer === 'GREEN') && (hits == null || (Array.isArray(hits) && hits.length === 0));
  });
  if (clean) {
    if (!await priorMatch(null,documents)) return hold('duplicate_check_requires_review');
  } else {
    const detail=checks[0]?.similarSearchInfo;
    if (checks.length!==1 || !['RED','GREEN'].includes(checks[0]?.answer) || !['RED','GREEN'].includes(detail?.answer) || (checks[0].checkType && checks[0].checkType!=='SIMILAR_SEARCH') ||
        !Array.isArray(detail?.duplicateApplicantHits) || !await priorMatch(detail.duplicateApplicantHits,documents))
      return hold('duplicate_check_requires_review');
  }
  return {status:'approved',reason:'review_green',digests,names};
}

async function reserveIdentity(tx: SQL, environment:Environment, coldkey:string, digests:string[]) {
  // Locks are ordered so concurrent applicants presenting the same documents can never both qualify.
  for (const digest of digests) await tx`SELECT pg_advisory_xact_lock(hashtextextended(${digest},132))`;
  const current: {identity_digest:string; coldkey:string}[] = await tx`SELECT identity_digest,coldkey FROM provider_sumsub_identity_claims WHERE environment=${environment}
    AND (coldkey=${coldkey} OR identity_digest = ANY(string_to_array(${digests.join(',')},',')))`;
  if (current.some(c => c.coldkey !== coldkey)) return false;
  if (current.length && !current.some(c => digests.includes(c.identity_digest))) return false;
  for (const digest of digests) await tx`INSERT INTO provider_sumsub_identity_claims(environment,identity_digest,coldkey)
    VALUES(${environment},${digest},${coldkey}) ON CONFLICT DO NOTHING`;
  return true;
}
export function createSumsub(sql:SQL, config:SumsubConfig | undefined, request?:Requester) {
  const client = config && sumsubClient(config,request);
  const allowed = (coldkey:string) => !!config && (config.environment === 'production' || config.sandboxColdkeys.has(coldkey));
  async function status(coldkey:string) {
    const empty={action:null,reason:null,application_id:null,support_review_required:false};
    if (!config || !allowed(coldkey)) return {environment:config?.environment ?? null,status:'not_started',available:false,...empty};
    const [row] = await sql`SELECT e.status,e.reason,e.reviewed_agreement_id,public.kitani_coldkey_blocked(${coldkey}) AS banned,
      (c.status='revoked' AND c.verification_source <> 'sumsub:review') AS revoked
      FROM (SELECT 1) one LEFT JOIN provider_sumsub_enrollments e ON e.coldkey=${coldkey} AND e.environment=${config.environment}
      LEFT JOIN subnet_zdr_coldkeys c ON c.coldkey=${coldkey}`;
    if (row.banned || row.revoked) return {environment:config.environment,status:'rejected',available:false,...empty};
    const reason=['identity_name_mismatch','identity_name_unavailable','legacy_identity_review','external_link_review','session_continuation_review','distant_locations_review','risk_evidence_unavailable','multiple_risk_signals_review','session_reverification_required','awaiting_activation','unbound_verification','operator_requested_reverification'].includes(row.reason) ? row.reason : null;
    const canCorrect=config.environment==='production' && row.status==='review' && reason==='identity_name_mismatch' && !!row.reviewed_agreement_id;
    const signed=canCorrect ? await currentAgreement(sql,coldkey) : undefined;
    const action=reason==='awaiting_activation' ? 'activate' : (reason==='unbound_verification' || reason==='operator_requested_reverification') && row.status==='review' ? 'restart' : signed ? (signed.application_id===row.reviewed_agreement_id ? 'correct_agreement' : 'recheck') : null;
    const supportReview = config.environment==='production' && (row.status==='rejected' ||
      (row.status==='review' && supportReviewReasons.has(row.reason)));
    return {environment:config.environment,status:row.status ?? 'not_started',available:true,reason,action,support_review_required:supportReview,application_id:action==='correct_agreement' ? row.reviewed_agreement_id : null};
  }
  async function start(coldkey:string,expectedExternalUserId:string) {
    if (!config || !client || !allowed(coldkey)) throw new HttpError(503,'Identity verification is unavailable for this account.');
    const state = await status(coldkey);
    if (!state.available || !['not_started','pending','retry'].includes(state.status)) throw new HttpError(403,'This account cannot start another verification.');
    if (config.environment === 'production' && !await signedOperatorAgreement(sql,coldkey)) throw new HttpError(409,'Sign the ZDR Operator Agreement before starting verification.');
    const [row] = await sql`SELECT external_user_id FROM provider_sumsub_enrollments WHERE environment=${config.environment} AND coldkey=${coldkey}`;
    if (!row || row.external_user_id!==expectedExternalUserId) throw new HttpError(409,'The verification attempt has changed.');
    return {token:await client.token(expectedExternalUserId),environment:config.environment};
  }
  let activeWebhooks = 0;
  async function webhook(r:Request) {
    if (!config || !client) throw upstream();
    const {event,digest} = await eventBody(r,config.webhookSecret);
    if (!event || !supportedEvents.has(event.type) || (config.environment === 'production' && event.testMode === true)) return;
    if (event.sandboxMode !== (config.environment === 'sandbox') && !(config.environment === 'production' && event.sandboxMode === undefined)) throw new HttpError(403,'Webhook environment mismatch.');
    if (!uuid.test(event.externalUserId)) return; // Another integration on the same tenant.
    if (typeof event.applicantId !== 'string' || !/^[a-z0-9]{24}$/.test(event.applicantId)) throw new HttpError(400,'Invalid applicant ID.');
    const stamp = event.createdAtMs || event.createdAt;
    if (typeof stamp !== 'string' || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,6})?Z?$/.test(stamp)) throw new HttpError(400,'Invalid event timestamp.');
    const date = new Date(stamp.replace(' ','T').replace(/Z?$/,'Z'));
    if (!Number.isFinite(date.getTime())) throw new HttpError(400,'Invalid event timestamp.');
    await reconcile(event,date,digest);
  }
  async function recheck(coldkey:string) {
    if (config?.environment!=='production') throw new HttpError(403,'Correction is unavailable.');
    const [row]=await sql`SELECT applicant_id,external_user_id FROM provider_sumsub_enrollments WHERE coldkey=${coldkey} AND environment='production'`;
    if (!row?.applicant_id) throw new HttpError(409,'No correction is awaiting a recheck.');
    await reconcile({type:'agreementCorrected',applicantId:row.applicant_id,externalUserId:row.external_user_id},null,null,coldkey);
    return status(coldkey);
  }
  async function reconcile(event:{type:string;applicantId:string;externalUserId:string},date:Date|null,digest:string|null,correctingColdkey?:string,reviewAgreement?:string) {
    if (!config || !client) throw upstream();
    if (activeWebhooks >= 4) throw upstream();
    activeWebhooks++;
    try {
      const retry = await sql.begin(async tx => {
        const [owner] = await tx`SELECT coldkey FROM provider_sumsub_enrollments WHERE environment=${config.environment} AND external_user_id=${event.externalUserId}`;
        if (!owner || (correctingColdkey && owner.coldkey !== correctingColdkey)) return;
        const coldkey = owner.coldkey;
        // Agreement signing uses the same lock. A decision always applies to the proof it examined.
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${coldkey},0))`;
        const [attempt] = await tx`SELECT id,country,session_binding FROM provider_kyc_attempts WHERE environment=${config.environment}
          AND coldkey=${coldkey} AND id=${event.externalUserId} FOR UPDATE`;
        const [row] = await tx`SELECT applicant_id,status,reason,reviewed_agreement_id,last_event_at,last_event_digest,updated_at FROM provider_sumsub_enrollments
          WHERE environment=${config.environment} AND coldkey=${coldkey} AND external_user_id=${event.externalUserId} FOR UPDATE`;
        if (!row || (date && row.last_event_at && new Date(row.last_event_at) > date)) return;
        if (digest && row.last_event_digest === digest) {
          if (row.reason!=='legacy_identity_review' || config.environment!=='production') return;
          const [clearance] = await tx`SELECT public.kitani_new_legacy_clearance(${coldkey},${event.applicantId},${row.updated_at}) AS reviewed`;
          if (!clearance?.reviewed) return;
        }
        if (row.applicant_id && row.applicant_id !== event.applicantId) return;
        const agreement = await currentAgreement(tx,coldkey);
        if (reviewAgreement) {
          if (row.status!=='review' || row.reason!=='identity_name_unavailable' || row.reviewed_agreement_id!==reviewAgreement ||
              agreement?.application_id!==reviewAgreement) throw new HttpError(409,'Name review changed.');
          await tx`INSERT INTO provider_audit(actor,action,application_id) VALUES('support','approved_document_name_recheck',${reviewAgreement})`;
        } else if (correctingColdkey && (row.status!=='review' || row.reason!=='identity_name_mismatch' || !agreement || !row.reviewed_agreement_id || row.reviewed_agreement_id===agreement.application_id))
          throw new HttpError(409,'Sign a corrected agreement before requesting another identity check.');
        // Serialize grants against reviewer bans as well as concurrent approvals for this wallet.
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${coldkey},132))`;
        const [block] = await tx`SELECT public.kitani_coldkey_blocked(${coldkey}) AS banned`;
        // A preview, a claimed QR, or an approval after the review cannot explain the vendor flags.
        const mobile:{mobile_country:string|null}[]=attempt ? await tx`SELECT mobile_country FROM provider_kyc_handoffs
          WHERE attempt_id=${attempt.id} AND NOT revoked AND claimed_at IS NOT NULL AND approved_at IS NOT NULL
          AND token_count>0 AND last_token_at<=${date ?? row.last_event_at ?? null} LIMIT 1` : [];
        let result: Decision;
        if (block.banned) result = hold('blocked');
        else if (row.status==='review' && routingHolds.has(row.reason)) result=hold(row.reason);
        else if (erasedEvents.has(event.type)) result = hold('applicant_inactive');
        else {
          try { result = await decision(config,client,event.applicantId,event.externalUserId,mobile.length>0,tx,coldkey,agreement); }
          catch (error) {
            if (!(error instanceof HttpError && error.status === 503)) throw error;
            result = hold('upstream_unavailable');
          }
        }
        const network=result.risk?.network;
        const advisories=result.risk?.advisories ?? [];
        if (attempt && result.risk) {
          const {country,network,strongSignals}=result.risk;
          const desktop=compareIpCountries(attempt.country,country);
          const observations=[desktop,...mobile.map(phone=>compareIpCountries(phone.mobile_country,country))];
          // A phone approved by the signed session can explain a country change.
          // Unknown origin data cannot establish a mismatch across the devices.
          let comparison='unavailable';
          if (observations.some(item=>item.comparison==='matched')) comparison='matched';
          else if (observations.every(item=>item.comparison==='different')) comparison='different';
          await tx`UPDATE provider_kyc_attempts SET applicant_ip_country=${desktop.country},country_comparison=${comparison},
            network_risk_labels=string_to_array(${network?.join(',') ?? null},','),risk_observed_at=now()
            WHERE environment=${config.environment} AND coldkey=${coldkey} AND id=${event.externalUserId}`;
          if (result.status==='approved' && comparison==='different' && strongSignals>0) result=hold('multiple_risk_signals_review');
        }
        // Persist a temporary hold and invite a redelivery if evidence is delayed.
        // Leaving its digest unset lets the identical signed event retry.
        const live = config.environment === 'production';
        if (live && result.status==='approved') {
          if (await legacyIdentityReview(tx,coldkey,event.applicantId,result.names!,result.digests!)) result=hold('legacy_identity_review');
          else if (await legacyFileEvidenceExists(tx,coldkey)) {
            try {
              const hashes = await approvedLegacyFileHashes(config,event.applicantId,request);
              // An empty list means every proven image exceeds the old portal's upload limit.
              // Missing metadata, images or permissions throw and hold verification below.
              if (hashes.length && await legacyFileConflict(tx,coldkey,hashes)) result=hold('legacy_identity_review');
            } catch (error) {
              if (!(error instanceof HttpError && error.status===503)) throw error;
              result=hold('upstream_unavailable');
            }
          }
        }
        const needsRetry = ['upstream_unavailable','duplicate_check_pending','risk_evidence_unavailable'].includes(result.reason);
        if (correctingColdkey && needsRetry) throw upstream();
        if (result.status === 'approved' && !attempt && row.status!=='approved') result=hold('unbound_verification');
        if (result.status === 'approved' && !await reserveIdentity(tx,config.environment,coldkey,result.digests!)) result=hold('identity_conflict');
        if (result.status==='approved') {
          // An already active, continuously green enrollment stays active. Any
          // interrupted or new verification must earn a fresh wallet signature.
          if (row.status !== 'approved' || (live && agreement?.application_id!==row.reviewed_agreement_id)) result = hold(attempt ? 'awaiting_activation' : 'unbound_verification');
        }
        if (live && result.status !== 'approved') {
          // Preserve grandfathered manual approvals. Only an existing Sumsub grant can be suspended by an automated review.
          await tx`UPDATE subnet_zdr_coldkeys SET status='revoked',verification_source='sumsub:review',updated_at=now()
            WHERE coldkey=${coldkey} AND status='verified' AND verification_method='sumsub' AND verification_source='sumsub:production'`;
        }
        await tx`UPDATE provider_sumsub_enrollments SET applicant_id=${event.applicantId}, status=${result.status},reason=${result.reason},
          reviewed_agreement_id=${agreement?.application_id ?? null},last_event_at=COALESCE(${date},last_event_at),
          last_event_digest=CASE WHEN ${!!correctingColdkey} THEN last_event_digest ELSE ${needsRetry ? null : digest} END,updated_at=now() WHERE environment=${config.environment} AND coldkey=${coldkey}`;
        if (digest && (row.reason!==result.reason || row.status!==result.status))
          await fraudEvent(tx,null,event.type==='applicantReviewed' && !needsRetry && result.reason!=='review_in_progress'?'kyc_review_completed':'kyc_review_updated',{coldkey,binding:attempt?.session_binding,attempt:event.externalUserId,
            labels:[result.reason,...advisories],network:network??undefined});
        if (row.status !== result.status) await tx`INSERT INTO provider_audit(actor,action,detail) VALUES('sumsub','identity_review',${config.environment+' '+coldkey+' '+result.reason})`;
        return needsRetry;
      });
      if (retry) throw upstream();
    } finally { activeWebhooks--; }
  }
  // Called only inside the transaction consuming a fresh activation challenge.
  async function activate(tx:SQL,coldkey:string) {
    if (!config || !allowed(coldkey)) throw new HttpError(403,'Verification is unavailable.');
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${coldkey},0))`;
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${coldkey},132))`;
    const [row] = await tx`SELECT e.reviewed_agreement_id FROM provider_sumsub_enrollments e
      JOIN provider_kyc_attempts a ON a.environment=e.environment AND a.coldkey=e.coldkey AND a.id=e.external_user_id
      WHERE e.environment=${config.environment} AND e.coldkey=${coldkey} AND e.status='review'
        AND e.reason='awaiting_activation' AND NOT public.kitani_coldkey_blocked(e.coldkey) FOR UPDATE OF e`;
    if (!row) throw new HttpError(409,'No verification is ready for activation.');
    if (config.environment==='production') {
      const agreement = await currentAgreement(tx,coldkey);
      if (!agreement || agreement.application_id !== row.reviewed_agreement_id) throw new HttpError(409,'The verified agreement has changed.');
      // Older hotkey-signed approved records derive their owner from the manual-review record.
      // Preserve that proven binding before replacing its verification method.
      await tx`UPDATE provider_applications a SET coldkey=${coldkey} FROM subnet_signed_operator_agreements s
        WHERE a.id=s.application_id AND s.coldkey=${coldkey} AND a.coldkey IS NULL AND a.agreement_version IN ('v1','v2')`;
      const [grant] = await tx`INSERT INTO subnet_zdr_coldkeys(coldkey,status,verification_method,verification_source)
        VALUES(${coldkey},'verified','sumsub','sumsub:production') ON CONFLICT(coldkey) DO UPDATE SET
        status='verified',verification_method='sumsub',verification_source='sumsub:production',verified_at=CASE WHEN subnet_zdr_coldkeys.verification_source='sumsub:production' THEN subnet_zdr_coldkeys.verified_at ELSE now() END,updated_at=now()
        WHERE subnet_zdr_coldkeys.status='verified' OR subnet_zdr_coldkeys.verification_source='sumsub:review' RETURNING coldkey`;
      if (!grant) throw new HttpError(403,'Verification is unavailable.');
      await tx`UPDATE provider_applications SET status='approved',reviewed_at=now(),reviewed_by='sumsub:production',upload_token_sha256=NULL
        WHERE id=${agreement.application_id} AND coldkey=${coldkey} AND status IN ('awaiting_id','pending_review') AND agreement_version='v3'
          AND coldkey_signature IS NOT NULL AND coldkey_message IS NOT NULL AND length(agreement_text)>0 AND length(agreement_sha256)=64`;

    }
    await tx`UPDATE provider_sumsub_enrollments SET status='approved',reason='coldkey_activated',updated_at=now()
      WHERE environment=${config.environment} AND coldkey=${coldkey}`;
    await tx`INSERT INTO provider_audit(actor,action,detail) VALUES('sumsub','identity_activated',${config.environment+' '+coldkey})`;
  }
  // Staff tooling only. Re-evaluate a specific held record after a parser update.
  // No browser route. Use the same signed-profile, risk, uniqueness and activation gates.
  async function reviewName(coldkey:string, applicantId:string, agreementId:string) {
    if (config?.environment!=='production') throw new HttpError(403,'Production only.');
    const [row]=await sql`SELECT external_user_id FROM provider_sumsub_enrollments
      WHERE environment='production' AND coldkey=${coldkey} AND applicant_id=${applicantId}
        AND reviewed_agreement_id=${agreementId} AND status='review' AND reason='identity_name_unavailable'`;
    if (!row) throw new HttpError(409,'Name review changed.');
    await reconcile({type:'nameReview',applicantId,externalUserId:row.external_user_id},null,null,coldkey,agreementId);
    return status(coldkey);
  }
  return {status,start,webhook,recheck,activate,reviewName};
}
