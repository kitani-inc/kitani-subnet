import { fraudEvent } from './fraud-events';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { randomBytes } from 'node:crypto';
import { sha256hex, validHotkey, verifyHotkeySignature } from './crypto';
import type { Deps } from './app';
import type { SQL } from 'bun';

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const cookieName = 'kp_operator';
const cookie = (token: string, age: number) =>
  `${cookieName}=${token}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
const sessionDigest = (r: Request) => {
  const token = (r.headers.get('cookie') ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? sha256hex(token) : null;
};
const norm = (value: unknown) => {
  try {
    if (typeof value !== 'string' || value.length > 100) throw Error();
    const bytes = decodeAddress(value);
    if (bytes.length !== 32) throw Error();
    return encodeAddress(bytes, 42);
  } catch { throw new HttpError(400, 'Choose a Substrate coldkey with a 32-byte public key.'); }
};
const registryUnavailable = () => new HttpError(503, 'The SN132 ownership registry is unavailable. Please retry shortly.');
export const managementVersion = 'coldkey-v1';
const transparencyStatement = "I am compliant with California's AI transparency laws.";

export type OperatorSession = {coldkey: string; message: string; signature: string};

export async function signedOperatorAgreement(sql: SQL, coldkey: string): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM subnet_signed_operator_agreements WHERE coldkey=${coldkey} LIMIT 1`;
  return rows.length > 0;
}

function liveVerification(sql: SQL, coldkey: string) {
  return sql`SELECT 1 FROM provider_sumsub_enrollments WHERE coldkey=${coldkey}
    AND environment='production' AND status='approved'`;
}

function hasLiveApproval(row: {status:string; verification_method:string; verification_source:string} | undefined, enrollment: {length:number}) {
  return row?.status === 'verified' && row.verification_method === 'sumsub'
    && row.verification_source === 'sumsub:production' && enrollment.length > 0;
}

export function createOperator(deps: Deps) {
  function checkWrite(r: Request) {
    if (r.headers.get('x-kitani-operator') !== '1' || r.headers.get('origin') !== new URL(deps.baseUrl).origin)
      throw new HttpError(403, 'Use the provider portal to manage this account.');
  }

  async function session(r: Request): Promise<OperatorSession> {
    const digest = sessionDigest(r);
    const [row] = digest ? await deps.sql`SELECT coldkey,message,signature FROM provider_operator_sessions
      WHERE digest=${digest} AND expires_at > now()` : [];
    if (!row) throw new HttpError(401, 'Sign in with your coldkey.');
    return row as OperatorSession;
  }

  async function challenge(raw: unknown) {
    const coldkey = norm(raw);
    const message = [new URL(deps.baseUrl).origin, 'Sign in to manage Kitani SN132 ZDR hotkeys.',
      transparencyStatement, 'Coldkey: ' + coldkey, 'Nonce: ' + randomBytes(24).toString('base64url'), 'Valid for 5 minutes. No transaction is authorized.'].join('\n');
    await deps.sql`INSERT INTO provider_operator_challenges(digest,coldkey,expires_at)
      VALUES(${sha256hex(message)},${coldkey},now() + interval '5 minutes')`;
    return {message};
  }

  async function login(body: any, r:Request) {
    const coldkey = norm(body?.coldkey), message = body?.message, signature = body?.signature;
    if (typeof message !== 'string' || message.length > 1024 || typeof signature !== 'string' || signature.length > 132)
      throw new HttpError(400, 'Invalid wallet proof.');
    if (body.transparencyConfirmed !== true || !message.split('\n').includes(transparencyStatement))
      throw new HttpError(400, 'Confirm California AI transparency compliance and sign a fresh message.');
    const digest = sha256hex(message);
    const [issued] = await deps.sql`SELECT 1 FROM provider_operator_challenges WHERE digest=${digest} AND coldkey=${coldkey} AND expires_at>now()`;
    if (!issued || !(await verifyHotkeySignature(coldkey, message, signature))) throw new HttpError(403, 'Invalid or expired wallet proof.');
    const token = randomBytes(32).toString('base64url');
    await deps.sql.begin(async tx => {
      const [used] = await tx`DELETE FROM provider_operator_challenges WHERE digest=${digest} AND coldkey=${coldkey} AND expires_at>now() RETURNING digest`;
      if (!used) throw new HttpError(403, 'The challenge has already been used or expired.');
      await tx`INSERT INTO provider_operator_sessions(digest,coldkey,message,signature,expires_at)
        VALUES(${sha256hex(token)},${coldkey},${message},${signature},now()+ interval '1 hour')`;
      await fraudEvent(tx,r,'coldkey_authenticated',{coldkey,binding:digest});
    });
    return {coldkey, cookie: cookie(token, 3600)};
  }

  async function ownerOf(hotkey: string): Promise<string | null> {
    if (!deps.ownerOf) throw registryUnavailable();
    try { return await deps.ownerOf(hotkey); } catch { throw registryUnavailable(); }
  }
  async function requireOwner(coldkey: string, hotkey: string) {
    if (!validHotkey(hotkey)) throw new HttpError(400, 'Invalid hotkey.');
    if (await ownerOf(hotkey) !== coldkey) throw new HttpError(403, 'This hotkey is not registered to the signed-in coldkey.');
  }

  async function dashboard(coldkey: string) {
    if (!deps.ownedMiners) throw registryUnavailable();
    const miners = await deps.ownedMiners(coldkey).catch(() => { throw registryUnavailable(); });
    const [verification, agreement, signed, enrollment, rows, exceptions, preferences] = await Promise.all([
      deps.sql`SELECT status,verification_method,verification_source FROM subnet_zdr_coldkeys WHERE coldkey=${coldkey}`,
      deps.sql`SELECT 1 FROM provider_operator_agreements WHERE coldkey=${coldkey} AND version=${managementVersion}`,
      signedOperatorAgreement(deps.sql, coldkey),
      liveVerification(deps.sql, coldkey),
      miners.length ? deps.sql`SELECT hotkey,coldkey,enabled,operator_blocked FROM subnet_zdr_providers WHERE hotkey = ANY(string_to_array(${miners.map(m => m.hotkey).join(',')}, ','))` : [],
      deps.sql`SELECT hotkey FROM provider_pending_zdr WHERE coldkey=${coldkey}`,
      deps.sql`SELECT hotkey FROM subnet_roster_preferences WHERE coldkey=${coldkey} AND preference='open'`,
    ]);
    const lookup = new Map(rows.map((row: any) => [row.hotkey, row]));
    const row = verification[0];
    const status = row?.status === 'revoked' && row.verification_source === 'sumsub:review'
      ? 'under_review' : row?.status ?? 'unverified';
    return {coldkey, verification_status: status, live_sumsub_approved: hasLiveApproval(verification[0], enrollment),
      zdr_agreement_signed: signed, agreement_version: managementVersion, agreement_accepted: !!agreement.length,
      miners: miners.map(m => {
        const row: any = lookup.get(m.hotkey);
        return {...m, tier_preference: preferences.some((p:{hotkey:string})=>p.hotkey===m.hotkey) ? 'open' : 'auto', ...(exceptions.some((x:{hotkey:string})=>x.hotkey===m.hotkey) ? {manual_exception:true} : {}), enabled: status === 'verified' && row?.enabled === true && row?.coldkey === coldkey && !row.operator_blocked,
          blocked: row?.operator_blocked === true};
      })};
  }
  async function accept(tx: SQL, actor: OperatorSession) {
    const text = deps.managementAgreement;
    if (!text) throw new HttpError(503,'Hotkey terms are unavailable.');
    const [verification] = await tx`SELECT status FROM subnet_zdr_coldkeys WHERE coldkey=${actor.coldkey}`;
    if (verification?.status !== 'verified') throw new HttpError(403,'Your coldkey must be verified first.');
    await tx`INSERT INTO provider_operator_agreements(coldkey,version,agreement_text,agreement_sha256,login_message,login_signature)
      VALUES(${actor.coldkey},${managementVersion},${text},${sha256hex(text)},${actor.message},${actor.signature}) ON CONFLICT DO NOTHING`;
  }
  async function setTierPreference(coldkey: string, hotkey: string, preference: unknown) {
    if (preference !== 'auto' && preference !== 'open') throw new HttpError(400,'Choose Auto or Open only.');
    await deps.sql.begin(async tx => {
      const [verification] = await tx`SELECT status FROM subnet_zdr_coldkeys WHERE coldkey=${coldkey} FOR UPDATE`;
      if (verification?.status !== 'verified') throw new HttpError(403,'Your coldkey must be verified.');
      await requireOwner(coldkey, hotkey);
      await tx`INSERT INTO subnet_roster_preferences(coldkey,hotkey,preference) VALUES(${coldkey},${hotkey},${preference})
        ON CONFLICT (hotkey,coldkey) DO UPDATE SET preference=excluded.preference,updated_at=now()`;
      await tx`INSERT INTO provider_audit(actor,action,detail) VALUES(${coldkey},'roster_preference',${hotkey+' '+preference})`;
    });
    return {ok:true, preference};
  }
  async function setEnabled(coldkey: string, hotkey: string, enabled: unknown) {
    if (!validHotkey(hotkey) || typeof enabled !== 'boolean') throw new HttpError(400,'Choose a registered hotkey and a boolean switch value.');
    await deps.sql.begin(async tx => {
      const [verification] = await tx`SELECT status,verification_method,verification_source FROM subnet_zdr_coldkeys WHERE coldkey=${coldkey} FOR UPDATE`;
      if (verification?.status !== 'verified') throw new HttpError(403,'Your coldkey must be verified.');
      await requireOwner(coldkey, hotkey);
      if (enabled) {
        const [already] = await tx`SELECT enabled,operator_blocked FROM subnet_zdr_providers
          WHERE hotkey=${hotkey} AND coldkey=${coldkey} FOR UPDATE`;
        if (already?.operator_blocked) throw new HttpError(403,'Kitani has suspended this hotkey.');
        if (already?.enabled) return;
        if (!hasLiveApproval(verification, await liveVerification(tx, coldkey)) &&
            !(await tx`SELECT 1 FROM provider_pending_zdr WHERE coldkey=${coldkey} AND hotkey=${hotkey}`).length)
          throw new HttpError(403,'Verify this coldkey with Sumsub before enabling another hotkey.');
        if (!(await signedOperatorAgreement(tx, coldkey))) throw new HttpError(409,'Sign the ZDR Operator Agreement first.');
        const [terms] = await tx`SELECT 1 FROM provider_operator_agreements WHERE coldkey=${coldkey} AND version=${managementVersion}`;
        if (!terms) throw new HttpError(409,'Accept the hotkey management terms first.');
        const [updated] = await tx`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${hotkey},${coldkey},true)
          ON CONFLICT(hotkey) DO UPDATE SET coldkey=EXCLUDED.coldkey,enabled=true,updated_at=now(),
          label=CASE WHEN subnet_zdr_providers.coldkey IS DISTINCT FROM EXCLUDED.coldkey THEN '' ELSE subnet_zdr_providers.label END
          WHERE NOT subnet_zdr_providers.operator_blocked RETURNING hotkey`;
        if (!updated) throw new HttpError(403,'Kitani has suspended this hotkey.');
      } else {
        await tx`UPDATE subnet_zdr_providers SET enabled=false,updated_at=now() WHERE hotkey=${hotkey} AND coldkey=${coldkey} AND enabled`;
      }
      await tx`INSERT INTO provider_audit(actor,action,detail) VALUES(${coldkey},${enabled ? 'zdr_enabled' : 'zdr_disabled'},${hotkey})`;
    });
    return {hotkey, enabled};
  }
  async function logout(r: Request) {
    const digest = sessionDigest(r);
    if (digest) await deps.sql.begin(async tx=>{
      const [previous]=await tx`DELETE FROM provider_operator_sessions WHERE digest=${digest} RETURNING coldkey,message`;
      if(previous) await fraudEvent(tx,r,'coldkey_session_ended',{coldkey:previous.coldkey,binding:sha256hex(previous.message)});
    });
    return cookie('',0);
  }
  return {session, checkWrite, challenge, login, dashboard, accept, ownerOf, requireOwner, setTierPreference, setEnabled, logout};
}
