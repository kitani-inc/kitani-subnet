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
    async link(id: string, returnUrl: string) {
      const response = await api('POST','/resources/sdkIntegrations/levels/-/websdkLink',{levelName:config.level,userId:id,ttlInSecs:900,
        redirect:{successUrl:returnUrl,rejectUrl:returnUrl}});
      let url: URL; try { url = new URL(response.url); } catch { throw upstream(); }
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !['api.sumsub.com','in.sumsub.com'].includes(url.hostname)) throw upstream();
      return url.href;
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
interface Decision { status: Status; reason: string; digests?: string[]; names?: string[] }
const hold = (reason:string): Decision => ({status:'review',reason});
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
async function decision(config: SumsubConfig, client: ReturnType<typeof sumsubClient>, id:string, externalId:string, agreement?:AgreementSigner): Promise<Decision> {
  const applicant = await client.applicant(id);
  if (applicant?.id !== id || applicant.externalUserId !== externalId || applicant.type !== 'individual' || applicant.deleted === true || applicant.review?.levelName !== config.level) return hold('applicant_mismatch');
  const review = applicant.review;
  if (review.reviewStatus !== 'completed') return {status:review.reviewStatus === 'onHold' ? 'review':'pending',reason:'review_in_progress'};
  if (review.reviewResult?.reviewAnswer === 'RED') return {status:review.reviewResult.reviewRejectType === 'RETRY' ? 'retry':'rejected',reason:'review_red'};
  if (review.reviewResult?.reviewAnswer !== 'GREEN') return hold('review_incomplete');
  if (!agreement && config.environment==='production') return hold('agreement_required');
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
  if (!clean) return hold('duplicate_check_requires_review');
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
export function createSumsub(sql:SQL, config:SumsubConfig | undefined, baseUrl:string, request?:Requester) {
  const client = config && sumsubClient(config,request);
  const allowed = (coldkey:string) => !!config && (config.environment === 'production' || config.sandboxColdkeys.has(coldkey));
  async function status(coldkey:string) {
    const empty={action:null,reason:null,application_id:null};
    if (!config || !allowed(coldkey)) return {environment:config?.environment ?? null,status:'not_started',available:false,...empty};
    const [row] = await sql`SELECT e.status,e.reason,e.reviewed_agreement_id,public.kitani_coldkey_blocked(${coldkey}) AS banned,
      (c.status='revoked' AND c.verification_source <> 'sumsub:review') AS revoked
      FROM (SELECT 1) one LEFT JOIN provider_sumsub_enrollments e ON e.coldkey=${coldkey} AND e.environment=${config.environment}
      LEFT JOIN subnet_zdr_coldkeys c ON c.coldkey=${coldkey}`;
    if (row.banned || row.revoked) return {environment:config.environment,status:'rejected',available:false,...empty};
    const reason=['identity_name_mismatch','identity_name_unavailable','legacy_identity_review'].includes(row.reason) ? row.reason : null;
    const canCorrect=config.environment==='production' && row.status==='review' && reason==='identity_name_mismatch' && !!row.reviewed_agreement_id;
    const signed=canCorrect ? await currentAgreement(sql,coldkey) : undefined;
    const action=signed ? (signed.application_id===row.reviewed_agreement_id ? 'correct_agreement' : 'recheck') : null;
    return {environment:config.environment,status:row.status ?? 'not_started',available:true,reason,action,application_id:action==='correct_agreement' ? row.reviewed_agreement_id : null};
  }
  async function start(coldkey:string) {
    if (!config || !client || !allowed(coldkey)) throw new HttpError(503,'Identity verification is unavailable for this account.');
    const state = await status(coldkey);
    if (!state.available || state.status === 'rejected') throw new HttpError(403,'This account cannot start another verification.');
    if (config.environment === 'production' && !await signedOperatorAgreement(sql,coldkey)) throw new HttpError(409,'Sign the ZDR Operator Agreement before starting verification.');
    await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey) VALUES(${config.environment},${coldkey}) ON CONFLICT DO NOTHING`;
    const [row] = await sql`SELECT external_user_id FROM provider_sumsub_enrollments WHERE environment=${config.environment} AND coldkey=${coldkey}`;
    return {url:await client.link(row.external_user_id,baseUrl+'/#account'),environment:config.environment};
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
  async function reconcile(event:{type:string;applicantId:string;externalUserId:string},date:Date|null,digest:string|null,correctingColdkey?:string) {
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
        const [row] = await tx`SELECT applicant_id,status,reason,reviewed_agreement_id,last_event_at,last_event_digest,updated_at FROM provider_sumsub_enrollments
          WHERE environment=${config.environment} AND coldkey=${coldkey} FOR UPDATE`;
        if (!row || (date && row.last_event_at && new Date(row.last_event_at) > date)) return;
        if (digest && row.last_event_digest === digest) {
          if (row.reason!=='legacy_identity_review' || config.environment!=='production') return;
          const [clearance] = await tx`SELECT public.kitani_new_legacy_clearance(${coldkey},${event.applicantId},${row.updated_at}) AS reviewed`;
          if (!clearance?.reviewed) return;
        }
        if (row.applicant_id && row.applicant_id !== event.applicantId) return;
        const agreement = await currentAgreement(tx,coldkey);
        if (correctingColdkey && (row.status!=='review' || row.reason!=='identity_name_mismatch' || !agreement || !row.reviewed_agreement_id || row.reviewed_agreement_id===agreement.application_id))
          throw new HttpError(409,'Sign a corrected agreement before requesting another identity check.');
        // Serialize grants against reviewer bans as well as concurrent approvals for this wallet.
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${coldkey},132))`;
        const [block] = await tx`SELECT public.kitani_coldkey_blocked(${coldkey}) AS banned`;
        let result: Decision;
        if (block.banned) result = hold('blocked');
        else if (erasedEvents.has(event.type)) result = hold('applicant_inactive');
        else {
          try { result = await decision(config,client,event.applicantId,event.externalUserId,agreement); }
          catch (error) {
            if (!(error instanceof HttpError && error.status === 503)) throw error;
            result = hold('upstream_unavailable');
          }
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
        const needsRetry = result.reason === 'upstream_unavailable' || result.reason === 'duplicate_check_pending';
        if (correctingColdkey && needsRetry) throw upstream();
        if (result.status === 'approved' && !await reserveIdentity(tx,config.environment,coldkey,result.digests!)) result=hold('identity_conflict');
        if (live && result.status === 'approved') {
          // Older hotkey-signed approved records derive their owner from the manual-review record.
          // Preserve that proven binding before replacing its verification method.
          await tx`UPDATE provider_applications a SET coldkey=${coldkey} FROM subnet_signed_operator_agreements s
            WHERE a.id=s.application_id AND s.coldkey=${coldkey} AND a.coldkey IS NULL AND a.agreement_version IN ('v1','v2')`;
          const [grant] = await tx`INSERT INTO subnet_zdr_coldkeys(coldkey,status,verification_method,verification_source)
            VALUES(${coldkey},'verified','sumsub','sumsub:production') ON CONFLICT(coldkey) DO UPDATE SET
            status='verified',verification_method='sumsub',verification_source='sumsub:production',verified_at=CASE WHEN subnet_zdr_coldkeys.verification_source='sumsub:production' THEN subnet_zdr_coldkeys.verified_at ELSE now() END,updated_at=now()
            WHERE subnet_zdr_coldkeys.status='verified' OR subnet_zdr_coldkeys.verification_source='sumsub:review' RETURNING coldkey`;
          if (!grant) result=hold('reviewer_revoked');
          else await tx`UPDATE provider_applications SET status='approved',reviewed_at=now(),reviewed_by='sumsub:production',upload_token_sha256=NULL
            WHERE id=${agreement!.application_id} AND coldkey=${coldkey} AND status IN ('awaiting_id','pending_review') AND agreement_version='v3'
              AND coldkey_signature IS NOT NULL AND coldkey_message IS NOT NULL AND length(agreement_text)>0 AND length(agreement_sha256)=64`;
        } else if (live) {
          // Preserve grandfathered manual approvals. Only an existing Sumsub grant can be suspended by an automated review.
          await tx`UPDATE subnet_zdr_coldkeys SET status='revoked',verification_source='sumsub:review',updated_at=now()
            WHERE coldkey=${coldkey} AND status='verified' AND verification_method='sumsub' AND verification_source='sumsub:production'`;
        }
        await tx`UPDATE provider_sumsub_enrollments SET applicant_id=${event.applicantId}, status=${result.status},reason=${result.reason},
          reviewed_agreement_id=${agreement?.application_id ?? null},last_event_at=COALESCE(${date},last_event_at),
          last_event_digest=CASE WHEN ${!!correctingColdkey} THEN last_event_digest ELSE ${needsRetry ? null : digest} END,updated_at=now() WHERE environment=${config.environment} AND coldkey=${coldkey}`;
        if (row.status !== result.status) await tx`INSERT INTO provider_audit(actor,action,detail) VALUES('sumsub','identity_review',${config.environment+' '+coldkey+' '+result.reason})`;
        return needsRetry;
      });
      if (retry) throw upstream();
    } finally { activeWebhooks--; }
  }
  return {status,start,webhook,recheck};
}
