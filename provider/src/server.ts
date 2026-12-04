import { SQL } from 'bun';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from './app';
import { Challenges, LoginLinks, Sessions, Vault, resendMailer } from './crypto';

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

try { await sql.unsafe(readFileSync(join(import.meta.dir, '../schema/103-provider.sql'), 'utf8')); }
catch (e: any) {
  if (e?.errno !== '42501') throw e;
  await sql`SELECT 1 FROM provider_applications, provider_documents, provider_audit LIMIT 0`
    .catch(() => { throw new Error('provider tables missing and this login cannot create them: apply provider/schema/103-provider.sql as the owner'); });
}

const key = (name: string) => Buffer.from(required(name), 'hex');
const gatewayUrl = process.env.KITANI_GATEWAY_URL ?? 'http://gateway:8090';
const registryUrl = process.env.KITANI_REGISTRY_URL ?? 'http://registry:8092';
const resendKey = secret('KITANI_PROVIDER_RESEND_KEY');
if (!resendKey) console.warn('no Resend key: admin sign-in and applicant emails are off');
const app = createApp({
  sql,
  agreement: readFileSync(join(import.meta.dir, '../agreement/v2.md'), 'utf8'),
  challenges: new Challenges(key('KITANI_PROVIDER_SESSION_KEY')),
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
  registered: async hotkey => {
    const r = await fetch(`${registryUrl}/v1/registered/${hotkey}`, { signal: AbortSignal.timeout(5000) });
    return r.ok ? !!(await r.json()).registered : null;
  },
  publicDir: join(import.meta.dir, '../public'),
});

setInterval(() => app.purgeExpired().then(n => n && console.log(`purged ${n} identity documents past retention`)).catch(e => console.error('purge', e)), 3600_000);
const port = Number(process.env.PORT ?? 8093);
Bun.serve({ port, maxRequestBodySize: 40 * 1024 * 1024, fetch: app.fetch });
console.log(`provider portal on :${port}`);
