import {caddyPeers,sanitizeIngress} from './provider-ingress';
import { SQL } from 'bun';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSumsubConfig } from './sumsub';
import { createApp } from './app';
import { LoginLinks, Sessions, Vault, validHotkey, resendMailer } from './crypto';

function secret(name: string) {
  const file = process.env[name + '_FILE'] ?? `/run/secrets/${name.toLowerCase()}`;
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : process.env[name];
}
const required = (name: string) => { const v = secret(name); if (!v) throw new Error(`missing secret ${name}`); return v; };

const dbUrl = new URL(required('DATABASE_URL'));
const ca = secret('POSTGRES_CA');
if (dbUrl.searchParams.get('sslmode') === 'verify-full' && !ca) throw new Error('sslmode=verify-full needs the postgres_ca secret');
dbUrl.searchParams.delete('sslmode'); dbUrl.searchParams.delete('connect_timeout');
const sql = new SQL(dbUrl.toString(), { max: 10, connectionTimeout: 10, ...(ca ? { tls: { ca, rejectUnauthorized: true } } : {}) });

// Schema and grants are installed by the deployment owner. The web process never
// creates tables or falls back to a more privileged connection.
const missing = await sql`SELECT t.rel, privilege FROM (VALUES
  ('subnet_zdr_coldkeys','SELECT INSERT UPDATE'),('subnet_zdr_providers','SELECT INSERT UPDATE'),
  ('provider_operator_challenges','SELECT INSERT DELETE'),('provider_operator_sessions','SELECT INSERT DELETE'),
  ('provider_operator_agreements','SELECT INSERT'),('provider_applications','SELECT INSERT UPDATE'),
  ('provider_kyc_attempts','SELECT INSERT UPDATE DELETE'),('provider_kyc_challenges','SELECT INSERT UPDATE DELETE'),
  ('kitani_fraud_events','SELECT DELETE'),('provider_kyc_activity','SELECT INSERT DELETE'),('provider_kyc_handoffs','SELECT INSERT UPDATE DELETE'),
  ('provider_sumsub_enrollments','SELECT INSERT UPDATE'),('provider_sumsub_identity_claims','SELECT INSERT'),
  ('provider_identity_bans','SELECT INSERT'),('provider_documents','SELECT INSERT UPDATE'),('provider_audit','SELECT INSERT'),('subnet_checks','SELECT')
) AS t(rel,privileges) CROSS JOIN LATERAL unnest(string_to_array(t.privileges,' ')) AS p(privilege)
WHERE NOT coalesce(has_table_privilege(current_user,to_regclass(t.rel),privilege),false)`;
if (missing.length) throw new Error('Provider database schema or permissions missing: ' + missing.map((row: {rel:string;privilege:string}) => row.rel + ' ' + row.privilege).join(', '));
await sql`SELECT public.kitani_legacy_document_match('', '[]'::jsonb), public.kitani_legacy_name_review('','','[]'::jsonb,'') LIMIT 0`;
await sql`SELECT vpn_ack_version,country_comparison,activated_at FROM provider_kyc_attempts LIMIT 0`;
await sql`SELECT reviewed_agreement_id FROM provider_sumsub_enrollments LIMIT 0`;
await sql`SELECT a.coldkey,a.coldkey_signature,a.coldkey_message,z.coldkey,z.operator_blocked
  FROM provider_applications a,subnet_zdr_providers z LIMIT 0`;

const key = (name: string) => Buffer.from(required(name), 'hex');
const gatewayUrl = process.env.KITANI_GATEWAY_URL ?? 'http://gateway:8090';
const registryUrl = process.env.KITANI_REGISTRY_URL ?? 'http://registry:8092';
const resendKey = secret('KITANI_PROVIDER_RESEND_KEY');
if (!resendKey) console.warn('no Resend key: admin sign-in and applicant emails are off');
const app = createApp({
  sql, sumsub:readSumsubConfig(secret),
  agreement: readFileSync(join(import.meta.dir, '../agreement/v3.md'), 'utf8'),
  managementAgreement: readFileSync(join(import.meta.dir, '../agreement/coldkey-v1.md'), 'utf8'),
  vault: new Vault(key('KITANI_PROVIDER_DOCUMENT_KEY')),
  sessions: new Sessions(key('KITANI_PROVIDER_SESSION_KEY')),
  links: new LoginLinks(),
  mail: resendKey ? resendMailer(resendKey, process.env.KITANI_PROVIDER_MAIL_FROM ?? 'Kitani <noreply@kitani.ai>') : null,
  baseUrl: process.env.KITANI_PROVIDER_URL ?? 'https://provider.kitani.ai',
  adminEmails: (process.env.KITANI_PROVIDER_ADMINS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  gateway: async path => { const r = await fetch(gatewayUrl + path, { signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(String(r.status)); return r.json(); },
  walletMiners: async address => {
    const res = await fetch(registryUrl + '/v1/wallet/' + address, {signal: AbortSignal.timeout(5000)});
    if (!res.ok) throw Error('Registry unavailable');
    return (await res.json()).miners;
  },
  ownerOf: async hotkey => {
    const r = await fetch(registryUrl + '/v1/registered/' + hotkey, {signal: AbortSignal.timeout(5000)});
    if (!r.ok) throw Error('Registry unavailable');
    const result = await r.json() as {registered:boolean; owner?:string};
    if (result.registered === false) return null;
    if (result.registered !== true || !validHotkey(result.owner ?? '')) throw Error('Invalid registry owner');
    return result.owner!;
  },
  ownedMiners: async coldkey => {
    const r = await fetch(registryUrl + '/v1/owners', {signal: AbortSignal.timeout(5000)});
    if (!r.ok) throw Error('Registry unavailable');
    const view = await r.json() as {netuid:number; owners:Record<string,string>; uids:Record<string,number>};
    if (view.netuid !== 132 || !view.owners || !view.uids) throw Error('Invalid registry snapshot');
    return Object.entries(view.owners).filter(([,owner]) => owner === coldkey).map(([hotkey]) => {
      const uid = view.uids[hotkey];
      if (!Number.isInteger(uid) || uid < 0) throw Error('Invalid registry UID');
      return {hotkey, uid};
    }).sort((a,b) => a.uid - b.uid);
  },
  registered: async hotkey => {
    const r = await fetch(`${registryUrl}/v1/registered/${hotkey}`, { signal: AbortSignal.timeout(5000) });
    return r.ok ? !!(await r.json()).registered : null;
  },
  publicDir: join(import.meta.dir, '../public'),
});

setInterval(() => app.purgeExpired().then(n => n && console.log(`purged ${n} identity documents past retention`)).catch(e => console.error('purge', e)), 3600_000);
const port = Number(process.env.PORT ?? 8093);
const fromCaddy=caddyPeers(process.env.KITANI_PROVIDER_PROXY_HOST || 'caddy');
Bun.serve({ port, maxRequestBodySize: 40 * 1024 * 1024, async fetch(request,server) {
  const socket=server.requestIP(request)?.address?.replace(/^::ffff:/,'') ?? null;
  sanitizeIngress(request,socket,!!socket && await fromCaddy(socket));
  return app.fetch(request);
}});
console.log(`provider portal on :${port}`);
