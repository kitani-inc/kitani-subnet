import type { SQL } from 'bun';
import { validHotkey } from './crypto';
import { HttpError } from './operator';

function subject(key: unknown, account: unknown): ['coldkey' | 'account_id', string] {
  if (typeof key==='string' && account==null && validHotkey(key)) return ['coldkey',key];
  if (typeof account==='string' && key==null && /^[a-zA-Z0-9_-]{1,128}$/.test(account)) return ['account_id',account];
  throw new HttpError(400,'Enter one complete coldkey or account ID.');
}

function cursor(value: unknown) {
  if (typeof value!=='string' || !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value)>9223372036854775807n)
    throw new HttpError(400,'Invalid activity cursor.');
  return value;
}

const reasons:Record<string,string>={
  session_device_change:'The previous event in this authenticated session used a different device cookie. Clearing cookies can also cause this.',
  session_country_change:'The network country differs from the previous event in this session. Geolocation is approximate.',
  paired_external_link:'External link access was reported during a desktop-approved phone handoff.',
  paired_distant_locations:'Distant network locations were reported during a desktop-approved phone handoff.',
  external_link_review:'Verification was held after a third-party link access signal.',
  session_continuation_review:'Sumsub reported a risky continuation of a verification session.',
  distant_locations_review:'Sumsub reported distant network locations during verification.',
  multiple_risk_signals_review:'Several risk signals together triggered review.',
  awaiting_activation:'The identity check passed. The operator still needs to sign with the coldkey.',
  review_green:'The identity check passed.',
  review_in_progress:'The identity check is still in progress.',
  browser_family_change:'The browser family changed within the same authenticated session.',
  browser_prefetch:'A browser reported a prefetch or prerender request.',
  telegram_preview:'The request identified itself as a Telegram link preview. An automated preview can occur before a message is sent.',
  link_preview:'A known preview crawler requested a verification route.',
  external_referral:'The reported referring site was a messaging service.',
  country_change:'The approximate network country changed. Mobile carriers and cross-border routing can cause this.',
  preview_then_device_change:'A preview requested this verification link. A later action in the same attempt used a different first-party device identifier.',
  preview_then_country_change:'A preview requested this verification link. A later action in the same attempt used a different approximate network country.',
};

export async function fraudTimeline(sql:SQL, params:URLSearchParams) {
  const [column,value]=subject(params.get('coldkey'),params.get('account'));
  const before=params.has('before')?cursor(params.get('before')):null;
  // First page by indexed subject, then compare only within each identified attempt.
  // A crawler IP or user-agent never establishes applicant ownership.
  const records=await sql`WITH page AS MATERIALIZED (
    SELECT * FROM public.kitani_fraud_events
    WHERE ${sql(column)}=${value} AND (${before}::bigint IS NULL OR id<${before}::bigint)
      AND observed_at>now()-interval '30 days' AND (reviewed_at IS NULL OR reviewed_at>now()-interval '3 days')
    ORDER BY id DESC LIMIT 51
  )
  SELECT p.id::text,p.event_type,p.observed_at,p.account_id,p.coldkey,p.session_id,p.device_id,host(p.client_ip) AS client_ip,
    p.country,p.region,p.asn,p.isp,p.network_risk,p.user_agent,p.referrer,p.risk_labels,p.reviewed_at,
    base.device_id IS NOT NULL AND p.device_id IS NOT NULL AND base.device_id<>p.device_id AS device_change,
    base.country IS NOT NULL AND p.country IS NOT NULL AND base.country<>p.country AS geo_change,
    prev.device_id IS NOT NULL AND p.device_id IS NOT NULL AND prev.device_id<>p.device_id AS session_device_change,
    prev.country IS NOT NULL AND p.country IS NOT NULL AND prev.country<>p.country AS session_country_change
  FROM page p LEFT JOIN LATERAL (
    SELECT b.country,b.device_id FROM public.kitani_fraud_events b
    WHERE p.event_type IN ('handoff_claimed','handoff_approved','kyc_activated','kyc_review_completed')
      AND b.event_type IN ('kyc_started','handoff_created') AND b.correlation_id=p.correlation_id AND b.coldkey=p.coldkey AND b.id<p.id
      AND b.observed_at>=p.observed_at-interval '1 hour' AND b.observed_at>now()-interval '30 days'
      AND (b.reviewed_at IS NULL OR b.reviewed_at>now()-interval '3 days')
      AND EXISTS (SELECT 1 FROM public.kitani_fraud_events v WHERE v.correlation_id=b.correlation_id
        AND v.coldkey=b.coldkey AND v.event_type='kyc_link_preview' AND v.id>b.id AND v.id<p.id AND v.observed_at BETWEEN b.observed_at AND p.observed_at
        AND (v.reviewed_at IS NULL OR v.reviewed_at>now()-interval '3 days'))
    ORDER BY b.id DESC LIMIT 1
   ) base ON true LEFT JOIN LATERAL (
    SELECT q.device_id,q.country FROM public.kitani_fraud_events q
    WHERE q.session_id=p.session_id AND q.id<p.id AND q.account_id IS NOT DISTINCT FROM p.account_id
      AND q.coldkey IS NOT DISTINCT FROM p.coldkey AND q.observed_at>now()-interval '30 days'
      AND (q.reviewed_at IS NULL OR q.reviewed_at>now()-interval '3 days')
    ORDER BY q.id DESC LIMIT 1
  ) prev ON true ORDER BY p.id DESC`;
  const events=records.slice(0,50).map((row:Record<string,any>)=>{
    const {device_change,geo_change,session_country_change,session_device_change,...e}=row;
    const labels=new Set<string>(e.risk_labels);
    if(session_country_change) labels.add('session_country_change');
    if(session_device_change) labels.add('session_device_change');
    if(device_change) labels.add('preview_then_device_change');
    if(geo_change) labels.add('preview_then_country_change');
    return {...e,risk_labels:[...labels],risk_reasons:[...labels].map(x=>reasons[x]??'Recorded signal: '+x.replace(/_/g,' '))};
  });
  return {events,next_before:records.length>50?events.at(-1)?.id:null};
}

export async function reviewFraudActivity(sql:SQL, reviewer:string, body:any) {
  const [column,value]=subject(body?.coldkey,body?.account);
  const through=cursor(body?.through_id);
  const rows=await sql`WITH eligible AS (
    SELECT 1 FROM public.kitani_fraud_events WHERE id=${through}::bigint AND ${sql(column)}=${value}
  ), marked AS (
    UPDATE public.kitani_fraud_events SET reviewed_at=now(), reviewed_by=${reviewer}
    WHERE ${sql(column)}=${value} AND id<=${through}::bigint AND reviewed_at IS NULL AND EXISTS(SELECT 1 FROM eligible)
    RETURNING 1
  ) SELECT count(*)::int AS reviewed FROM marked`;
  return {reviewed:rows[0].reviewed};
}
