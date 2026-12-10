import { fraudEvent } from './fraud-events';
import type { SQL } from 'bun';
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { sha256hex } from './crypto';
import { HttpError, type OperatorSession } from './operator';
import { kycClient } from './kyc-sessions';

const mobileOrigin = 'https://kitani.ai';
const cors = {'access-control-allow-origin':mobileOrigin, 'access-control-allow-credentials':'true', vary:'Origin'};
const cookieName = '__Host-kp_mobile';
const validToken = (x:unknown): x is string => typeof x==='string' && /^[A-Za-z0-9_-]{43}$/.test(x);
function cookie(r:Request,name:string) {
  return (r.headers.get('cookie')??'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1);
}
const reply=(data:unknown,status=200,headers:Record<string,string>={})=>Response.json(data,{status,headers:{'cache-control':'no-store',...headers}});
const invalid=()=>new HttpError(403,'This pairing session is unavailable. Start a new QR code on your desktop.');
type Context={
  sql:SQL;origin:string;environment?:string;entryKey?:Buffer;actor:()=>Promise<OperatorSession>;checkWrite:()=>void;
  kyc:{requireActive:(a:OperatorSession,r:Request)=>Promise<{id:string}>};
  sumsub:{start:(coldkey:string,attemptId:string)=>Promise<{token:string}>};
};

// The initial redirect observes a referral only when a browser supplies one. A
// preview bot's separate visit cannot mark another browser's pairing as risky.
function referredFromMessenger(r:Request) {
  const raw=r.headers.get('referer');
  if(!raw) return false;
  try {
    const host=new URL(raw).hostname.toLowerCase();
    return ['t.me','telegram.me','telegram.org','discord.com','discordapp.com','web.whatsapp.com']
      .some(domain=>host===domain || host.endsWith('.'+domain));
  } catch {return false;}
}
const entryCookie='__Host-kp_pair_entry';
const signEntry=(key:Buffer,data:string)=>createHmac('sha256',key).update('kitani-kyc-mobile-entry-v1:'+data).digest('hex');
function readEntry(r:Request,key?:Buffer) {
  const raw=cookie(r,entryCookie);
  const match=raw?.match(/^(\d{13})\.([01])\.([0-9a-f]{64})$/);
  if(!key || !match || Number(match[1])<Date.now() || Number(match[1])>Date.now()+65_000 ||
    !timingSafeEqual(Buffer.from(match[3],'hex'),Buffer.from(signEntry(key,match[1]+'.'+match[2]),'hex'))) throw invalid();
  return match[2]==='1';
}

export async function kycHandoffRoute(r:Request, ctx:Context):Promise<Response|undefined> {
  const path=new URL(r.url).pathname;
  if(path==='/kyc/pair' && r.method==='GET'){
    if(!ctx.entryKey) throw invalid();
    const data=(Date.now()+60_000)+'.'+(referredFromMessenger(r)?'1':'0');
    // Browsers inherit the incoming fragment across a redirect without a fragment.
    // Only the Kitani mobile page reads it; neither server receives it in the URL.
    return new Response(null,{status:302,headers:{location:mobileOrigin+'/kyc-mobile','referrer-policy':'no-referrer',
      'cache-control':'no-store','set-cookie':entryCookie+'='+data+'.'+signEntry(ctx.entryKey,data)+'; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Strict'}});
  }
  if(path.startsWith('/api/kyc-mobile/')) {
    if(r.headers.get('origin')!==mobileOrigin) return reply({error:'Open verification on kitani.ai.'},403);
    if(r.method==='OPTIONS') return new Response(null,{status:204,headers:{...cors,'access-control-allow-methods':'POST','access-control-allow-headers':'Content-Type, X-Kitani-Mobile','access-control-max-age':'300'}});
    if(r.method!=='POST' || r.headers.get('x-kitani-mobile')!=='1') return reply({error:'Use the mobile verification page.'},403,cors);
    try { return await mobileRequest(r,path,ctx); }
    catch(e) { if(e instanceof HttpError) return reply({error:e.message},e.status,cors); throw e; }
  }
  const prefix='/api/operator/verification/handoff';
  if(path!==prefix && !path.startsWith(prefix+'/')) return;
  if(r.method!=='GET') ctx.checkWrite();
  const actor=await ctx.actor();
  const binding=sha256hex(actor.message);
  const attempt=await ctx.kyc.requireActive(actor,r);
  const desktop=cookie(r,'kp_operator');
  if(!validToken(desktop)) throw invalid();
  const digest=sha256hex(desktop);
  const {sql}=ctx;
  if(path===prefix && r.method==='POST'){
    if((await r.json().catch(()=>null))?.sessionBinding!==binding) throw invalid();
    const qr=randomBytes(32).toString('base64url');
    const country=kycClient(r).country;
    return sql.begin(async tx=>{
      await tx`SELECT id FROM provider_kyc_attempts WHERE id=${attempt.id} FOR UPDATE`;
      const [count]=await tx`SELECT count(*)::int AS n FROM provider_kyc_handoffs WHERE attempt_id=${attempt.id} AND created_at>now()-interval '10 minutes'`;
      if(count.n>=5) throw new HttpError(429,'Too many pairing codes. Wait ten minutes and try again.');
      await tx`UPDATE provider_kyc_handoffs SET revoked=true WHERE attempt_id=${attempt.id} AND NOT revoked`;
      const [h]=await tx`INSERT INTO provider_kyc_handoffs(attempt_id,qr_digest,desktop_session_digest,desktop_country)
        VALUES(${attempt.id},${sha256hex(qr)},${digest},${country}) RETURNING id,expires_at`;
      await fraudEvent(tx,r,'handoff_created',{coldkey:actor.coldkey,binding,attempt:attempt.id});
      return reply({id:h.id,token:qr,expiresAt:h.expires_at});
    });
  }
  const m=path.slice(prefix.length).match(/^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/approve)?$/i);
  if(!m) throw invalid();
  if(!m[2] && r.method==='GET'){
    const [h]=await sql`SELECT mobile_country, desktop_country, CASE WHEN revoked OR expires_at<=now() THEN 'expired'
      WHEN approved_at IS NOT NULL THEN 'approved' WHEN claimed_at IS NOT NULL THEN 'claimed' ELSE 'pending' END AS state
      FROM provider_kyc_handoffs WHERE id=${m[1]} AND attempt_id=${attempt.id} AND desktop_session_digest=${digest}`;
    if(!h) throw invalid();
    return reply({state:h.state,country:h.mobile_country,geoReview:!!(h.desktop_country && h.mobile_country && h.desktop_country!==h.mobile_country)});
  }
  if(m[2] && r.method==='POST'){
    const b=await r.json().catch(()=>null);
    if(b?.sessionBinding!==binding || typeof b?.code!=='string' || !/^\d{6}$/.test(b.code)) throw invalid();
    // A wrong code consumes the pairing, bounding guesses even across concurrent requests.
    const h=await sql.begin(async tx=>{
      const [paired]=await tx`UPDATE provider_kyc_handoffs SET revoked=code_digest<>${sha256hex(m[1]+':'+b.code)},
          approved_at=CASE WHEN code_digest=${sha256hex(m[1]+':'+b.code)} THEN now() END,
          expires_at=LEAST(now()+interval '20 minutes',(SELECT expires_at FROM provider_kyc_attempts WHERE id=${attempt.id}))
        WHERE id=${m[1]} AND attempt_id=${attempt.id} AND desktop_session_digest=${digest} AND NOT revoked AND claimed_at IS NOT NULL
        AND approved_at IS NULL AND expires_at>now() RETURNING revoked,external_referral`;
      if(paired && !paired.revoked && paired.external_referral) {
        await tx`UPDATE provider_sumsub_enrollments SET status='review', reason='external_link_review', updated_at=now()
          WHERE external_user_id=${attempt.id} AND coldkey=${actor.coldkey} AND (status IN ('pending','retry') OR (status='review' AND reason='awaiting_activation'))`;
        await tx`UPDATE provider_kyc_handoffs SET revoked=true WHERE id=${m[1]}`;
      }
      if (paired && !paired.revoked) await fraudEvent(tx,r,paired.external_referral?'handoff_held':'handoff_approved',{
        coldkey:actor.coldkey,binding,attempt:attempt.id,labels:paired.external_referral?['external_referral']:[]});
      return paired;
    });
    if(!h || h.revoked) throw invalid();
    if(h.external_referral) throw new HttpError(409,'This verification was opened from a messaging service. Contact provider support for review before trying again.');
    return reply({state:'approved'});
  }
  throw new HttpError(405,'Method unavailable.');
}

async function mobileRequest(r:Request,path:string,{sql,sumsub,environment,entryKey}:Context){
  if(!environment) throw invalid();
  if(path==='/api/kyc-mobile/claim'){
    const token=(await r.json().catch(()=>null))?.token;
    if(!validToken(token)) throw invalid();
    const external=readEntry(r,entryKey);
    const mobile=randomBytes(32).toString('base64url');
    const code=String(randomInt(1_000_000)).padStart(6,'0');
    const client=kycClient(r);
    await sql.begin(async tx=>{
    const [h]=await tx`UPDATE provider_kyc_handoffs h SET claimed_at=now(),external_referral=${external}, mobile_digest=${sha256hex(mobile)},mobile_country=${client.country},
      mobile_ip=${client.ip},mobile_browser=${client.browser},code_digest=encode(sha256(convert_to(h.id::text||':'||${code},'UTF8')),'hex'),
      expires_at=now()+interval '2 minutes'
      FROM provider_kyc_attempts a,provider_operator_sessions s WHERE h.qr_digest=${sha256hex(token)} AND h.claimed_at IS NULL
      AND NOT h.revoked AND h.expires_at>now() AND a.id=h.attempt_id AND a.environment=${environment} AND a.activated_at IS NULL AND a.expires_at>now()
      AND s.digest=h.desktop_session_digest AND s.coldkey=a.coldkey AND s.expires_at>now() RETURNING a.id,a.coldkey,h.desktop_country`;
    if(!h) throw invalid();
    const labels=external?['external_referral']:[];
    if(h.desktop_country && client.country && h.desktop_country!==client.country) labels.push('country_change');
    await fraudEvent(tx,r,'handoff_claimed',{coldkey:h.coldkey,attempt:h.id,binding:sha256hex(mobile),labels});
    });
    return reply({code},200,{...cors,'set-cookie':cookieName+'='+mobile+'; Path=/; Max-Age=1320; Secure; HttpOnly; SameSite=Strict'});
  }
  if(path!=='/api/kyc-mobile/token') throw new HttpError(404,'Unknown mobile operation.');
  const token=cookie(r,cookieName);
  if(!validToken(token)) throw invalid();
  return sql.begin(async tx=>{
    const [h]=await tx`SELECT a.id AS attempt_id,a.coldkey,h.id,h.approved_at,h.token_count,h.last_token_at FROM provider_kyc_handoffs h
      JOIN provider_kyc_attempts a ON a.id=h.attempt_id JOIN provider_operator_sessions s ON s.digest=h.desktop_session_digest AND s.coldkey=a.coldkey
      WHERE h.mobile_digest=${sha256hex(token)} AND NOT h.revoked AND h.expires_at>now() AND a.expires_at>now()
      AND a.environment=${environment} AND a.activated_at IS NULL AND s.expires_at>now() FOR UPDATE OF h`;
    if(!h) throw invalid();
    if(!h.approved_at) throw new HttpError(409,'Waiting for approval from your desktop.');
    if(h.token_count>=6 || (h.last_token_at && Date.now()-Number(new Date(h.last_token_at))<15_000)) throw new HttpError(429,'Please wait before requesting another verification token.');
    await tx`UPDATE provider_kyc_handoffs SET token_count=token_count+1,last_token_at=now() WHERE id=${h.id}`;
    const client=kycClient(r);
    await tx`INSERT INTO provider_kyc_activity(environment,coldkey,session_binding,stage,attempt_id,client_ip,country,browser)
      VALUES(${environment},${h.coldkey},${sha256hex(token)},'mobile_token',${h.attempt_id},${client.ip},${client.country},${client.browser})`;
    const sdk=await sumsub.start(h.coldkey,h.attempt_id);
    return reply({token:sdk.token},200,cors);
  });
}
