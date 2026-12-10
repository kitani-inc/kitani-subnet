import { BlockList, isIP } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import type { SQL } from 'bun';
import { HttpError, signedOperatorAgreement, type OperatorSession } from './operator';
import { sha256hex, verifyHotkeySignature } from './crypto';

// Caddy overwrites X-Kitani-Peer with its direct peer, and the provider port is private.
// Source: https://www.cloudflare.com/ips/ . Unknown proxies contribute no location.
const edge = new BlockList();
for (const range of [
  '173.245.48.0/20','103.21.244.0/22','103.22.200.0/22','103.31.4.0/22','141.101.64.0/18','108.162.192.0/18',
  '190.93.240.0/20','188.114.96.0/20','197.234.240.0/22','198.41.128.0/17','162.158.0.0/15','104.16.0.0/13',
  '104.24.0.0/14','172.64.0.0/13','131.0.72.0/22','2400:cb00::/32','2606:4700::/32','2803:f800::/32',
  '2405:b500::/32','2405:8100::/32','2a06:98c0::/29','2c0f:f248::/32',
]) {
  const [address, bits] = range.split('/');
  edge.addSubnet(address, Number(bits), isIP(address) === 6 ? 'ipv6' : 'ipv4');
}
export function kycClient(r: Request) {
  const peer = r.headers.get('x-kitani-peer') ?? '';
  const isEdge = !!isIP(peer) && edge.check(peer,isIP(peer)===6?'ipv6':'ipv4');
  const candidate = isEdge ? r.headers.get('cf-connecting-ip') : peer;
  const cc = isEdge ? r.headers.get('cf-ipcountry') : null;
  return {
    ip: candidate && isIP(candidate) ? candidate : null,
    country: cc && /^[A-Z]{2}$/.test(cc) && cc!=='XX' ? cc : null,
    browser: (r.headers.get('user-agent') ?? '').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,300),
  };
}
function browserFamily(ua:string):string|null {
  for (const [name,pattern] of [
    ['edge', /Edg(?:A|iOS)?\//], ['firefox',/(Firefox|FxiOS)\//], ['chrome',/(Chrome|CriOS)\//],
    ['safari',/Version\/.+Safari\//],
  ] as const) if (pattern.test(ua)) return name;
  return null;
}
export const sessionBinding=(actor:OperatorSession)=>sha256hex(actor.message);
const forbidden=()=>new HttpError(403,'Sign in with the coldkey and session that started this verification.');
const limited=()=>new HttpError(429,'Too many verification attempts. Please try again later.');

export function createKycSessions(sql:SQL, environment:string|undefined, origin:string) {
  const env=environment ?? 'off';
  async function lock(tx:SQL,coldkey:string) {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${coldkey},0))`;
  }
  async function log(tx:SQL,actor:OperatorSession,r:Request,stage:string,id:string|null) {
    const c=kycClient(r);
    await tx`INSERT INTO provider_kyc_activity(environment,coldkey,session_binding,stage,attempt_id,client_ip,country,browser)
      VALUES(${env},${actor.coldkey},${sessionBinding(actor)},${stage},${id},${c.ip},${c.country},${c.browser})`;
  }
  async function requireActive(actor:OperatorSession,r:Request,tx:SQL=sql) {
    const [attempt]=await tx`SELECT * FROM provider_kyc_attempts WHERE environment=${env} AND coldkey=${actor.coldkey}
      AND session_binding=${sessionBinding(actor)} AND expires_at>now() AND activated_at IS NULL`;
    if (!attempt) throw forbidden();
    return attempt;
  }
  async function challenge(actor:OperatorSession,r:Request,purpose:unknown) {
    if (purpose!=='start' && purpose!=='activate') throw new HttpError(400,'Invalid signature purpose.');
    return sql.begin(async tx=>{
      await lock(tx,actor.coldkey);
      const id=purpose==='activate'?(await requireActivation(tx,actor)).id:null;
      const binding=sessionBinding(actor);
      const message=[origin,purpose==='start'?'Start identity verification for this Kitani SN132 coldkey.':'Activate verified Kitani SN132 privileges for this coldkey.',
        'Coldkey: '+actor.coldkey,'Environment: '+env,'Session: '+binding,...(id?['Attempt: '+id]:[]),
        'Nonce: '+randomBytes(24).toString('base64url'),'Valid for five minutes. No transaction is authorized.'].join('\n');
      await tx`INSERT INTO provider_kyc_challenges(environment,coldkey,session_binding,purpose,attempt_id,digest,expires_at)
        VALUES(${env},${actor.coldkey},${binding},${purpose},${id},${sha256hex(message)},now()+interval '5 minutes')
        ON CONFLICT(environment,coldkey,session_binding,purpose) DO UPDATE SET digest=EXCLUDED.digest,expires_at=EXCLUDED.expires_at,attempt_id=EXCLUDED.attempt_id`;
      await log(tx,actor,r,'challenge_'+purpose,id);
      return {message};
    });
  }
  async function consume(tx:SQL,actor:OperatorSession,purpose:string,body:any,id:string|null=null) {
    if (typeof body?.message!=='string' || body.message.length>1024 || typeof body?.signature!=='string' || body.signature.length>132) throw forbidden();
    const [row]=await tx`DELETE FROM provider_kyc_challenges WHERE environment=${env} AND coldkey=${actor.coldkey}
      AND session_binding=${sessionBinding(actor)} AND purpose=${purpose} AND expires_at>now() AND digest=${sha256hex(body.message)}
      AND attempt_id IS NOT DISTINCT FROM ${id}::uuid RETURNING digest`;
    if (!row || !await verifyHotkeySignature(actor.coldkey,body.message,body.signature)) throw forbidden();
  }
  // A clean delayed review can be activated from a fresh login by the same coldkey.
  // The new login can only sign the final decision. SDK and mobile access never rebind.
  async function activationAttempt(tx:SQL,actor:OperatorSession) {
    const [row]=await tx`SELECT a.id,a.session_binding,a.expires_at>now() AND EXISTS(SELECT 1 FROM provider_operator_sessions s
      WHERE s.coldkey=a.coldkey AND s.expires_at>now() AND encode(sha256(convert_to(s.message,'UTF8')),'hex')=a.session_binding) AS live
      FROM provider_kyc_attempts a JOIN provider_sumsub_enrollments e ON e.external_user_id=a.id
        AND e.coldkey=a.coldkey AND e.environment=a.environment
      WHERE a.environment=${env} AND a.coldkey=${actor.coldkey} AND a.activated_at IS NULL
        AND e.status='review' AND e.reason='awaiting_activation' AND e.updated_at>now()-interval '7 days'`;
    return row;
  }
  async function activationAction(actor:OperatorSession,tx:SQL=sql) {
    const a=await activationAttempt(tx,actor);
    if (!a) return 'restart';
    return !a.live || a.session_binding===sessionBinding(actor)?'activate':'original_session';
  }
  async function requireActivation(tx:SQL,actor:OperatorSession) {
    const a=await activationAttempt(tx,actor);
    if (!a) throw new HttpError(409,'Verification is not ready for activation.');
    if (a.live && a.session_binding!==sessionBinding(actor)) throw forbidden();
    return a;
  }
  async function token(actor:OperatorSession,r:Request,body:any) {
    const c=kycClient(r), binding=sessionBinding(actor);
    return sql.begin(async tx=>{
      await lock(tx,actor.coldkey);
      const [enrollment]=await tx`SELECT status,reason,external_user_id FROM provider_sumsub_enrollments WHERE environment=${env} AND coldkey=${actor.coldkey} FOR UPDATE`;
      const restarting=body?.renew!==true && enrollment?.status==='review' &&
        (enrollment.reason==='unbound_verification' || enrollment.reason==='operator_requested_reverification' ||
         (enrollment.reason==='awaiting_activation' && await activationAction(actor,tx)==='restart'));
      if (!restarting && enrollment && !['pending','retry'].includes(enrollment.status)) throw new HttpError(409,'Verification is already under review or complete.');
      const [restricted]=await tx`SELECT public.kitani_coldkey_blocked(${actor.coldkey}) OR EXISTS(SELECT 1 FROM subnet_zdr_coldkeys
        WHERE coldkey=${actor.coldkey} AND status='revoked' AND verification_source<>'sumsub:review') AS blocked`;
      if (restricted.blocked) throw forbidden();
      if (env==='production' && !await signedOperatorAgreement(tx,actor.coldkey)) throw new HttpError(409,'Sign the ZDR Operator Agreement first.');
      if (body?.renew!==true) {
        if (body?.vpnAcknowledged!==true) throw new HttpError(400,'Read and acknowledge the network guidance before starting verification.');
        await consume(tx,actor,'start',body);
      }
      const [active]=await tx`SELECT id,session_binding,activated_at FROM provider_kyc_attempts WHERE environment=${env}
        AND coldkey=${actor.coldkey} AND expires_at>now() FOR UPDATE`;
      let id:string;
      if (active && !restarting) {
        if (active.session_binding!==binding || active.activated_at || active.id!==enrollment?.external_user_id) throw forbidden();
        id=active.id;
      } else {
        if (body?.renew===true) throw forbidden();
        // Serialize the shared IP budget across wallets, including different provider instances.
        if (c.ip) await tx`SELECT pg_advisory_xact_lock(hashtextextended(${c.ip},731))`;
        const [budget]=await tx`SELECT
          (SELECT count(*) FROM provider_kyc_activity WHERE stage='started' AND environment=${env} AND coldkey=${actor.coldkey} AND observed_at>now()-interval '24 hours')>=2 OR
          (SELECT count(*) FROM provider_kyc_activity WHERE stage='started' AND client_ip=${c.ip}::inet AND observed_at>now()-interval '1 hour')>=12 AS exhausted`;
        if (budget.exhausted) throw limited();
        id=randomUUID();
        await tx`DELETE FROM provider_kyc_attempts WHERE environment=${env} AND coldkey=${actor.coldkey}`;
        await tx`INSERT INTO provider_kyc_attempts(id,environment,coldkey,session_binding,expires_at,client_ip,country,browser,vpn_acknowledged_at,vpn_ack_version)
          VALUES(${id},${env},${actor.coldkey},${binding},now()+interval '1 hour',${c.ip},${c.country},${c.browser},now(),'network-guidance-v1')`;
        await tx`INSERT INTO provider_sumsub_enrollments(environment,coldkey,external_user_id)
          VALUES(${env},${actor.coldkey},${id}) ON CONFLICT(environment,coldkey) DO UPDATE SET external_user_id=EXCLUDED.external_user_id,
          applicant_id=NULL,last_event_at=NULL,last_event_digest=NULL,reviewed_agreement_id=NULL,status='pending',reason='started',updated_at=now()`;
        await log(tx,actor,r,'started',id);
      }
      const [issued]=await tx`UPDATE provider_kyc_attempts SET last_token_at=now(),token_count=token_count+1
        WHERE id=${id} AND (last_token_at IS NULL OR last_token_at<=now()-interval '10 seconds') AND token_count<24 RETURNING id`;
      if (!issued) throw limited();
      await log(tx,actor,r,body?.renew===true?'token_renewal':'token_requested',id);
      return id;
    });
  }
  async function activate(actor:OperatorSession,r:Request,body:any,grant:(tx:SQL,coldkey:string)=>Promise<unknown>) {
    return sql.begin(async tx=>{
      await lock(tx,actor.coldkey);
      const attempt=await requireActivation(tx,actor);
      await consume(tx,actor,'activate',body,attempt.id);
      const [bound]=await tx`SELECT 1 FROM provider_sumsub_enrollments WHERE environment=${env} AND coldkey=${actor.coldkey}
        AND external_user_id=${attempt.id} AND reason='awaiting_activation' AND status='review' FOR UPDATE`;
      if (!bound) throw new HttpError(409,'Verification requires review.');
      await grant(tx,actor.coldkey);
      await tx`UPDATE provider_kyc_attempts SET activated_at=now() WHERE id=${attempt.id}`;
      await log(tx,actor,r,'activated',attempt.id);
      return {ok:true};
    });
  }

  async function observe(actor:OperatorSession,r:Request) {
    if (env!=='production') return;
    const c=kycClient(r), binding=sessionBinding(actor);
    const [approved]=await sql`SELECT a.id FROM provider_kyc_attempts a JOIN provider_sumsub_enrollments e ON a.id=e.external_user_id
      WHERE a.environment=${env} AND a.coldkey=${actor.coldkey} AND a.activated_at IS NOT NULL AND e.status='approved'`;
    if (!approved) return;
    const hold=await sql.begin(async tx=>{
      await lock(tx,actor.coldkey);
      const [previous]=await tx`SELECT country,browser,observed_at FROM provider_kyc_activity
        WHERE session_binding=${binding} AND attempt_id=${approved.id} AND observed_at>=now()-interval '10 minutes'
        AND stage IN ('activated','privilege_session') ORDER BY observed_at DESC LIMIT 1`;
      const earlier=browserFamily(previous?.browser ?? ''),current=browserFamily(c.browser);
      if (previous && c.country && previous.country && c.country!==previous.country && earlier && current && earlier!==current) {
        const [held]=await tx`UPDATE provider_sumsub_enrollments SET status='review',reason='session_reverification_required',updated_at=now()
          WHERE external_user_id=${approved.id} AND status='approved' RETURNING coldkey`;
        if (held) {
          await tx`UPDATE subnet_zdr_coldkeys SET status='revoked',verification_source='sumsub:review',updated_at=now()
            WHERE coldkey=${actor.coldkey} AND verification_source='sumsub:production'`;
          await log(tx,actor,r,'session_reverification_required',approved.id);
        }
        return true;
      }
      if (!previous || earlier!==current || c.country!==previous.country || Date.now()-Number(new Date(previous.observed_at))>=60_000)
        await log(tx,actor,r,'privilege_session',approved.id);
      return false;
    });
    if (hold) throw new HttpError(403,'Verification requires a session security review.');
  }
  return {challenge,token,activate,observe,requireActive,activationAction};
}
