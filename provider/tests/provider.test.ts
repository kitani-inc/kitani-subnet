import { runMigration } from './migration';
import { SQL } from 'bun';
import { beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cryptoWaitReady, encodeAddress, sr25519PairFromSeed, sr25519Sign } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { ADMIN_PAGE, createApp, renderAgreement, type Deps } from '../src/app';
import { LoginLinks, Sessions, Vault, sha256hex } from '../src/crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required (a disposable test database)');
const sql = new SQL(url);
const root = join(import.meta.dir, '..');
const ADMIN = 'admin@example.com';
const sent: { to: string; subject: string; text: string; html: string }[] = [];

let app: ReturnType<typeof createApp>, deps: Deps, pair: any, hotkey: string, coldkey: string, coldPair: any, sibling: string, registered: boolean | null = true;
const owners = new Map<string,string>();
const leaderboard = { epoch: { current: 10, last_closed: 9 }, miners: [] as any[] };
beforeAll(async () => {
  await runMigration(sql, readFileSync(join(root, '../gateway/schema/114-roster-preferences.sql'), 'utf8').replace(/^(?:BEGIN|COMMIT|GRANT .*);$/gm,''));
  await cryptoWaitReady();
  coldPair = sr25519PairFromSeed(randomBytes(32)); coldkey = encodeAddress(coldPair.publicKey, 42);
  sibling = encodeAddress(randomBytes(32),42);
  pair = sr25519PairFromSeed(randomBytes(32)); hotkey = encodeAddress(pair.publicKey, 42);
  await runMigration(sql, readFileSync(join(root, '../gateway/schema/100-subnet.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, '../gateway/schema/101-subnet-zdr.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, 'schema/103-provider.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, '../gateway/schema/104-coldkey-zdr.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, 'schema/104-provider-coldkeys.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, 'schema/105-sumsub.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, '../gateway/schema/106-verified-capacity.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, 'schema/107-legacy-identity.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, 'schema/108-kyc-sessions.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, 'schema/110-kyc-handoffs.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, 'schema/111-fraud-events.sql'), 'utf8'));
  await runMigration(sql, readFileSync(join(root, 'schema/113-manual-zdr.sql'), 'utf8'));
  const key = randomBytes(32);
  app = createApp(deps = { sql, agreement: readFileSync(join(root, 'agreement/v3.md'), 'utf8'),
    managementAgreement: readFileSync(join(root,'agreement/coldkey-v1.md'),'utf8'),
    ownerOf: async h => { if (registered === null) throw Error('registry offline'); return registered && owners.get(h) || null; },
    ownedMiners: async c => [...owners].filter(([,owner]) => owner === c).map(([h],uid) => ({hotkey:h,uid})), vault: new Vault(randomBytes(32)),
    sessions: new Sessions(key), links: new LoginLinks(), mail: async (to, message) => { sent.push({ to, ...message }); },
    baseUrl: 'https://provider.test', adminEmails: [ADMIN],
    walletMiners: async address => address === hotkey ? [{hotkey, uid: 0}] : [],
    gateway: async () => leaderboard, registered: async () => registered, publicDir: join(root, 'public') });
});
beforeEach(async () => {
  await sql`TRUNCATE public.provider_zdr_exceptions, public.kitani_fraud_events,provider_kyc_handoffs,provider_kyc_attempts,provider_kyc_activity,provider_kyc_challenges,provider_legacy_name_reviews,provider_legacy_identity_refs,provider_legacy_namesake_decisions,provider_identity_bans,provider_sumsub_identity_claims,provider_sumsub_enrollments,provider_audit, provider_documents, provider_applications, subnet_zdr_legacy_migration, subnet_zdr_providers, subnet_zdr_coldkeys, provider_operator_agreements, provider_operator_sessions, provider_operator_challenges, subnet_checks`;
  app = createApp(deps); owners.clear(); owners.set(hotkey,coldkey); owners.set(sibling,coldkey);
  leaderboard.miners = []; sent.length = 0; registered = true;
});

const call = (path: string, init: RequestInit = {}) => app.fetch(new Request('http://provider.test' + path, init));
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9', ...headers }, body: JSON.stringify(body) });
const DETAILS = { legal_name: 'Example GmbH', entity: 'a limited company under the laws of Germany', registration_number: 'HRB 1',
  address: 'Hauptstr. 1, Berlin', email: 'ops@example.com', hosting_provider: 'RunPod', models: 'qwen/qwen3.8-27b-uncensored',
  signer_name: 'Erika Muster', signer_title: 'Director' };
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(200)]);

const origin = {origin:'https://provider.test','x-kitani-operator':'1'};
async function proof(key = coldPair) {
  const coldkey = encodeAddress(key.publicKey,42);
  const {message} = await (await post('/api/operator/challenge',{coldkey},origin)).json();
  const signature = u8aToHex(sr25519Sign(new TextEncoder().encode(message),key));
  return {coldkey, message, signature, transparencyConfirmed:true};
}
async function operatorCookie(key = coldPair) {
  const r = await post('/api/operator/session',await proof(key),origin);
  expect(r.status).toBe(200);
  return r.headers.get('set-cookie')!.split(';')[0];
}
async function signedApplication(over: Record<string, unknown> = {}) {
  const cookie = await operatorCookie(), headers = {...origin,cookie};
  const fields = {hotkey,...DETAILS};
  const preview = await post('/api/agreement/preview',fields,headers);
  if (!preview.ok) return preview;
  const {sha256,version} = await preview.json();
  return post('/api/applications', {...fields, accept:true,agreement_version:version,agreement_sha256:sha256,...over}, headers);
}
async function legacySubmission() {
  const {id} = await (await signedApplication()).json();
  for (const kind of ['id_front','selfie']) {
    const sealed = deps.vault.seal(JPEG, id+'|'+kind);
    await sql`INSERT INTO provider_documents(id,application_id,kind,mime,bytes,sha256,iv,ciphertext)
      VALUES(${crypto.randomUUID()},${id},${kind},'image/jpeg',${JPEG.length},${sha256hex(JPEG)},${sealed.iv},${sealed.ciphertext})`;
  }
  await sql`UPDATE provider_applications SET status='pending_review',id_submitted_at=now() WHERE id=${id}`;
  return id;
}
async function legacyApproved(id: string) {
  await verify(coldkey);
  await sql`UPDATE provider_applications SET status='approved',reviewed_at=now(),reviewed_by='legacy reviewer' WHERE id=${id}`;
  await sql`UPDATE subnet_zdr_coldkeys SET source_application_id=${id} WHERE coldkey=${coldkey}`;
}
async function adminCookie() {
  expect((await post('/api/admin/login', { email: ADMIN.toUpperCase() })).status).toBe(200);
  const token = sent.pop()!.text.match(/#login=([A-Za-z0-9_-]+)/)![1];
  const r = await post('/api/admin/session', { token });
  expect(r.status).toBe(200);
  return r.headers.get('set-cookie')!.split(';')[0];
}

test('the agreement is filled in with the operator details and cannot be injected into', () => {
  const text = renderAgreement(readFileSync(join(root, 'agreement/v2.md'), 'utf8'), { ...DETAILS, legal_name: '**Evil** ## Corp', hotkey }, new Date('2026-12-03T10:00:00Z'));
  expect(text).toContain('as of December 3, 2026');
  expect(text).toContain('Evil  Corp');
  expect(text).not.toContain('{{');
  expect(text).toContain(hotkey);
});

test('signed agreement survives reload; direct ID upload retired and private data stays off the public view', async () => {
  const r = await signedApplication();
  expect(r.status).toBe(201);
  const result = await r.json();
  expect(result).not.toHaveProperty('upload_token');
  expect((await signedApplication()).status).toBe(409);
  const [row] = await sql`SELECT status,agreement_sha256,upload_token_sha256 FROM provider_applications WHERE id=${result.id}`;
  expect(row).toMatchObject({status:'awaiting_id',agreement_sha256:result.agreement_sha256,upload_token_sha256:null});
  expect((await post('/api/applications/'+result.id+'/documents',{})).status).toBe(410);
  expect((await sql`SELECT count(*)::int AS n FROM provider_documents`)[0].n).toBe(0);
  const adminView = await (await dashboard(await operatorCookie())).json();
  expect(adminView).toMatchObject({zdr_agreement_signed:true,verification_status:'unverified',live_sumsub_approved:false});
  const acct = await (await call('/api/account?hotkey=' + hotkey)).json();
  expect(acct.zdr).toEqual({approved:false,enabled:false});
  expect(JSON.stringify(acct)).not.toContain('Example GmbH');
});

test('coldkey sign-in requires the signed transparency statement and an explicit confirmation', async () => {
  const payload = await proof();
  const statement = "I am compliant with California's AI transparency laws.";
  expect(payload.message.split('\n')).toContain(statement);
  for (const transparencyConfirmed of [undefined, false, 'true', 1]) {
    const r = await post('/api/operator/session', {...payload,transparencyConfirmed},origin);
    expect(r.status).toBe(400);
    expect(r.headers.get('set-cookie')).toBeNull();
  }
  expect((await post('/api/operator/session', {...payload,message:payload.message.replace(statement,'')},origin)).status).toBe(400);
  expect((await post('/api/operator/session', payload,origin)).status).toBe(200);
});

test('a signature by another key or over another message is refused', async () => {
  const other = sr25519PairFromSeed(randomBytes(32));
  const {message} = await proof();
  const bad = u8aToHex(sr25519Sign(new TextEncoder().encode(message), other));
  expect((await post('/api/operator/session', {coldkey, message, signature: bad, transparencyConfirmed:true},origin)).status).toBe(403);
  const forged = message+'tampered';
  const sig = u8aToHex(sr25519Sign(new TextEncoder().encode(forged), pair));
  expect((await post('/api/operator/session', {coldkey, message:forged, signature:sig, transparencyConfirmed:true},origin)).status).toBe(403);
  expect((await signedApplication({ accept: false })).status).toBe(400);
});

test('admin: email sign-in link only for the allowed address; manual approvals closed; historical documents open and are logged', async () => {
  const id = await legacySubmission();

  expect((await call('/api/admin/applications')).status).toBe(401);
  expect((await post('/api/admin/login', { email: 'someone@example.com' })).status).toBe(200);   // same answer, no email
  expect(sent).toHaveLength(0);
  expect((await post('/api/admin/session', { token: 'made-up' })).status).toBe(403);
  await post('/api/admin/login', { email: ADMIN });
  const link = sent.pop()!;
  expect(link.to).toBe(ADMIN);
  const token = link.text.match(/#login=([A-Za-z0-9_-]+)/)![1];
  expect(link.html).toContain(`href="https://provider.test/admin#login=${token}"`);
  expect((await post('/api/admin/session', { token })).status).toBe(200);
  expect((await post('/api/admin/session', { token })).status).toBe(403);                         // one use only
  const cookie = await adminCookie();
  const list = await (await call('/api/admin/applications', { headers: { cookie } })).json();
  expect(list.applications.map((a: any) => a.id)).toEqual([id]);
  const detail = await (await call('/api/admin/applications/' + id, { headers: { cookie } })).json();
  const front = detail.documents.find((d: any) => d.kind === 'id_front');
  const img = await call('/api/admin/documents/' + front.id, { headers: { cookie } });
  expect(img.headers.get('content-type')).toBe('image/jpeg');
  expect(new Uint8Array(await img.arrayBuffer())).toEqual(JPEG);

  // writes need the admin header (CSRF)
  expect((await post(`/api/admin/applications/${id}/decision`, { decision: 'approve' }, { cookie })).status).toBe(403);
  expect((await post(`/api/admin/applications/${id}/decision`, { decision:'approve' }, {cookie,'x-kitani-admin':'1'})).status).toBe(410);
  expect(await sql`SELECT coldkey FROM subnet_zdr_coldkeys`).toHaveLength(0);
  await legacyApproved(id);
  expect((await post(`/api/admin/applications/${id}/decision`, { decision: 'revoke' }, { cookie, 'x-kitani-admin': '1' })).status).toBe(200);
  expect((await sql`SELECT status FROM subnet_zdr_coldkeys WHERE coldkey=${coldkey}`)[0].status).toBe('revoked');

  expect(sent).toHaveLength(1);
  expect(sent[0].to).toBe(DETAILS.email);
  expect(sent[0].html).toContain('Your ZDR approval has been revoked.');
  const actions = (await sql`SELECT action FROM provider_audit ORDER BY id`).map((r: any) => r.action);
  expect(actions).toEqual(expect.arrayContaining(['login_denied', 'login_link_sent', 'login', 'view_application', 'view_document', 'revoke']));
});

test('a second application for an approved hotkey is refused; documents are purged after retention', async () => {
  const id = await legacySubmission();
  await legacyApproved(id);
  expect((await signedApplication()).status).toBe(409);
  await sql`UPDATE provider_applications SET reviewed_at = now() - interval '31 days' WHERE id=${id}`;
  expect(await app.purgeExpired()).toBe(2);
  const docs = await sql`SELECT ciphertext, purged_at FROM provider_documents WHERE application_id=${id}`;
  expect(docs.every((d: any) => d.ciphertext === null && d.purged_at)).toBe(true);
});

test('account: check reasons without scores; failed admissions marked as not zeroing the epoch', async () => {
  leaderboard.miners = [{ hotkey, online: true, tier: 'open', models: ['qwen/qwen3.8-27b-uncensored'], online_since: Date.now(), epoch_requests: 3, last_weight: 0.1, last_uptime: 1, last_gated: false }];
  await sql`INSERT INTO subnet_checks(hotkey,epoch,kind,model,ok,detail) VALUES
    (${hotkey},1,'verify','m',false,'admission:spread_mismatch'), (${hotkey},1,'verify','m',false,'spread_mismatch'),
    (${hotkey},1,'liveness','m',true,null), (${hotkey},1,'spot','m',true,null)`;
  const a = await (await call('/api/account?hotkey=' + hotkey)).json();
  expect(a.miner).toMatchObject({ online: true, epoch_requests: 3 });
  expect(a.liveness_24h).toEqual({ ok: 1, total: 1 });
  const kinds = a.checks.map((c: any) => [c.kind, c.ok, c.reason, c.gates_epoch]);
  expect(kinds).toEqual(expect.arrayContaining([['admission', false, 'spread_mismatch', false], ['recheck', false, 'spread_mismatch', true], ['spot', true, null, false]]));
  expect((await call('/api/account?hotkey=not-a-hotkey')).status).toBe(400);
});

test('pages are served with a content security policy', async () => {
  const r = await call('/');
  expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(await r.text()).toContain('Your miner');
  expect((await call('/admin')).headers.get('content-type')).toContain('text/html');
});

test('wallet lookup normalizes SS58 prefixes and rejects Ethereum accounts', async () => {
  const address = encodeAddress(pair.publicKey, 0);
  expect(await (await call('/api/wallet?address=' + address)).json()).toEqual({miners: [{hotkey, uid: 0}]});
  expect((await call('/api/wallet?address=0x' + 'ab'.repeat(20))).status).toBe(400);
});

test('only hotkeys registered on the subnet can apply; a registry outage is a retryable 503', async () => {
  registered = false;
  const r = await signedApplication();
  expect(r.status).toBe(403); expect((await r.json()).error).toContain('not registered');
  registered = null;
  expect((await signedApplication()).status).toBe(503);
  expect((await sql`SELECT count(*)::int AS n FROM provider_applications`)[0].n).toBe(0);
});

test('applications left unreviewed for 60 days are withdrawn and their documents purged', async () => {
  const id = await legacySubmission();
  await sql`UPDATE provider_applications SET created_at = now() - interval '59 days', id_submitted_at = now() - interval '59 days' WHERE id=${id}`;
  expect(await app.purgeExpired()).toBe(0);
  await sql`UPDATE provider_applications SET created_at = now() - interval '61 days', id_submitted_at = now() - interval '61 days' WHERE id=${id}`;
  expect(await app.purgeExpired()).toBe(2);
  expect((await sql`SELECT status FROM provider_applications WHERE id=${id}`)[0].status).toBe('withdrawn');
});

test('the admin list is paged', async () => {
  const { id } = await (await signedApplication()).json();
  const [row] = await sql`SELECT * FROM provider_applications WHERE id=${id}`;
  for (let i = 0; i < ADMIN_PAGE + 5; i++)
    await sql`INSERT INTO provider_applications ${sql({ ...row, id: crypto.randomUUID(), hotkey: encodeAddress(randomBytes(32), 42), status: 'rejected', upload_token_sha256: null })}`;
  const cookie = await adminCookie();
  const page = async (q: string) => (await call('/api/admin/applications' + q, { headers: { cookie } })).json();
  const a = await page('');
  expect(a.applications).toHaveLength(ADMIN_PAGE); expect(a.next_offset).toBe(ADMIN_PAGE);
  const b = await page('?offset=' + a.next_offset);
  expect(b.applications).toHaveLength(6); expect(b.next_offset).toBeNull();
  expect(new Set([...a.applications, ...b.applications].map((x: any) => x.id)).size).toBe(ADMIN_PAGE + 6);
});

const toggle = (cookie: string, h: string, enabled: unknown, headers = origin) =>
  call('/api/operator/hotkeys/'+h+'/zdr',{method:'PUT',headers:{cookie,...headers,'content-type':'application/json'},body:JSON.stringify({enabled})});
const tier = (cookie:string, preference:unknown, headers=origin) =>
  call('/api/operator/hotkeys/'+hotkey+'/tier',{method:'PUT',headers:{cookie,...headers,'content-type':'application/json'},body:JSON.stringify({preference})});
const terms = (cookie: string) => post('/api/operator/agreement',{version:'coldkey-v1',accepted:true},{cookie,...origin});
const dashboard = (cookie: string) => call('/api/operator',{headers:{cookie}});
async function verify(cold: string) {
  await sql`INSERT INTO subnet_zdr_coldkeys(coldkey,status,verification_method,verification_source) VALUES(${cold},'verified','manual','test')`;
}

async function liveApproval(cold: string) {
  await sql`UPDATE subnet_zdr_coldkeys SET verification_method='sumsub',verification_source='sumsub:production' WHERE coldkey=${cold}`;
  await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey,status) VALUES('production',${cold},'approved')`;
}

test('challenges are single-use across concurrent requests, scoped, expiring, and sessions can be revoked', async () => {
  const payload = await proof();
  const results = await Promise.all([post('/api/operator/session', payload, origin),post('/api/operator/session',payload,origin)]);
  expect(results.map(r=>r.status).sort()).toEqual([200,403]);
  const login = results.find(r=>r.ok)!, token = login.headers.get('set-cookie')!;
  expect(token).toContain('HttpOnly; Secure; SameSite=Strict');
  const cookie = token.split(';')[0];
  expect((await dashboard('')).status).toBe(401);
  expect((await call('/api/admin/me',{headers:{cookie}})).status).toBe(401);
  expect((await (await dashboard(cookie)).json()).coldkey).toBe(coldkey);
  expect((await call('/api/operator/session',{method:'DELETE',headers:{cookie,...origin}})).status).toBe(200);
  expect((await dashboard(cookie)).status).toBe(401);
  const expired = await proof();
  await sql`UPDATE provider_operator_challenges SET expires_at=now()-interval '1 second'`;
  expect((await post('/api/operator/session',expired,origin)).status).toBe(403);
});

test('self-service requires verified wallet, fresh ownership and explicit terms; only selected hotkey is enabled', async () => {
  const a = await operatorCookie();
  const otherPair = sr25519PairFromSeed(randomBytes(32)), other = encodeAddress(otherPair.publicKey,42);
  const b = await operatorCookie(otherPair);
  const strangerHot = encodeAddress(randomBytes(32),42);
  owners.set(strangerHot,other);
  expect((await tier(a,'open')).status).toBe(403);
  expect((await toggle(a,hotkey,true)).status).toBe(403);
  await verify(coldkey); await verify(other);
  await liveApproval(coldkey); await liveApproval(other);
  expect((await toggle(a,hotkey,true)).status).toBe(409);
  expect((await signedApplication()).status).toBe(201);
  const fields={hotkey:strangerHot,...DETAILS}, bHeaders={cookie:b,...origin};
  const pv=await (await post('/api/agreement/preview',fields,bHeaders)).json();
  expect((await post('/api/applications',{...fields,accept:true,agreement_version:pv.version,agreement_sha256:pv.sha256},bHeaders)).status).toBe(201);
  expect((await toggle(a,hotkey,true)).status).toBe(409);
  expect((await terms(a)).status).toBe(200);
  expect((await terms(b)).status).toBe(200);
  expect((await toggle(a,hotkey,true,{...origin,origin:'https://other.test'})).status).toBe(403);
  expect((await toggle(a,hotkey,true, {...origin,'x-kitani-operator':''})).status).toBe(403);
  expect((await toggle(a,hotkey,'true')).status).toBe(400);
  expect((await toggle(a,hotkey,true)).status).toBe(200);
  expect((await toggle(b,hotkey,false)).status).toBe(403);
  expect((await toggle(a,strangerHot,true)).status).toBe(403);
  const view = await (await dashboard(a)).json();
  expect(view.miners).toEqual([{hotkey,uid:0,enabled:true,blocked:false,tier_preference:'auto'},{hotkey:sibling,uid:1,enabled:false,blocked:false,tier_preference:'auto'}]);
  expect((await tier(b,'open')).status).toBe(403);
  expect((await tier(a,'open',{...origin,origin:'https://other.test'})).status).toBe(403);
  expect((await tier(a,'both')).status).toBe(400);
  expect((await tier(a,'open')).status).toBe(200);
  const saved = await (await dashboard(a)).json();
  expect(saved.verification_status).toBe('verified');
  expect(saved.miners).toEqual([{...view.miners[0],tier_preference:'open'},view.miners[1]]);
  expect((await tier(a,'auto')).status).toBe(200);
  expect((await (await dashboard(a)).json()).miners).toEqual(view.miners);
  registered=null;
  expect((await toggle(a,sibling,true)).status).toBe(503);
  registered=true;
  owners.set(hotkey,other);
  expect((await toggle(a,hotkey,false)).status).toBe(403);
  expect((await (await call('/api/account?hotkey='+hotkey)).json()).zdr.enabled).toBe(false);
  expect((await (await dashboard(b)).json()).miners.find((m:any)=>m.hotkey===hotkey).enabled).toBe(false);
  expect((await toggle(b,hotkey,true)).status).toBe(200);
  await sql`UPDATE subnet_zdr_providers SET enabled=false,operator_blocked=true WHERE hotkey=${hotkey}`;
  expect((await toggle(b,hotkey,true)).status).toBe(403);
  expect((await (await dashboard(b)).json()).miners.find((m:any)=>m.hotkey===hotkey).blocked).toBe(true);
  expect((await toggle(a,sibling,true)).status).toBe(200);
  expect((await toggle(a,sibling,false)).status).toBe(200);
  expect((await call('/api/account?hotkey='+sibling)).status).toBe(200);
});

test('reviewer can revoke a migrated coldkey with no application while other coldkeys remain active', async () => {
  await verify(coldkey);
  const other = encodeAddress(randomBytes(32),42); await verify(other);
  await liveApproval(coldkey); await liveApproval(other);
  await sql`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${hotkey},${coldkey},true),(${sibling},${other},true)`;
  const body = {note:'review withdrawn'}, path = '/api/admin/coldkeys/'+coldkey+'/revoke';
  expect((await post(path,body,{cookie:await operatorCookie(),...origin})).status).toBe(401);
  const cookie = await adminCookie();
  expect(await (await post(path,body,{cookie,'x-kitani-admin':'1'})).json()).toEqual({ok:true,disabled:1});
  expect((await sql`SELECT enabled FROM subnet_zdr_providers WHERE hotkey=${sibling}`)[0].enabled).toBe(true);
  expect((await toggle(await operatorCookie(),hotkey,true)).status).toBe(403);
});

test('legacy signed originals remain usable; re-enabling and additional switches require live Sumsub', async () => {
  const {id} = await (await signedApplication()).json();
  const text = renderAgreement(readFileSync(join(root,'agreement/v2.md'),'utf8'),{...DETAILS,hotkey},new Date());
  await sql`UPDATE provider_applications SET agreement_version='v2',agreement_text=${text},agreement_sha256=${sha256hex(text)},coldkey_message=NULL,
    coldkey_signature=NULL,hotkey_message='prior challenge',hotkey_signature='prior signature' WHERE id=${id}`;
  await legacyApproved(id);
  // Bootstrap an already-enabled switch, as it would exist at migration, and restore its historical approval.
  await liveApproval(coldkey);
  await sql`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${hotkey},${coldkey},true)`;
  await sql`UPDATE subnet_zdr_coldkeys SET verification_method='manual',verification_source='portal_manual_review' WHERE coldkey=${coldkey}`;
  await sql`UPDATE provider_sumsub_enrollments SET environment='sandbox' WHERE coldkey=${coldkey}`;
  const c = await operatorCookie();
  expect((await (await dashboard(c)).json())).toMatchObject({verification_status:'verified',zdr_agreement_signed:true,live_sumsub_approved:false});
  expect((await terms(c)).status).toBe(200);
  expect((await toggle(c,hotkey,true)).status).toBe(200);
  expect((await toggle(c,sibling,true)).status).toBe(403);
  expect((await toggle(c,hotkey,false)).status).toBe(200);
  expect((await toggle(c,hotkey,true)).status).toBe(403);
  expect((await sql`SELECT hotkey_signature FROM provider_applications WHERE id=${id}`)[0].hotkey_signature).toBe('prior signature');
});

test('manual verifications without a full signed agreement can sign now; revoked verifications cannot', async () => {
  await verify(coldkey);
  expect((await signedApplication()).status).toBe(201);
  const admin = await adminCookie();
  const ban = await post('/api/admin/coldkeys/'+coldkey+'/revoke',{note:'suspended'},{cookie:admin,'x-kitani-admin':'1'});
  expect(ban.status).toBe(200);
  expect((await signedApplication()).status).toBe(403);
  expect((await sql`SELECT verification_source FROM subnet_zdr_coldkeys WHERE coldkey=${coldkey}`)[0].verification_source).toBe('reviewer_revoked');
});

test('a live name mismatch lets only the signer correct a name with a new immutable signed agreement',async () => {
  const {id} = await (await signedApplication()).json();
  const old = (await sql`SELECT agreement_text,agreement_sha256,signed_at,coldkey_signature,signer_name FROM provider_applications WHERE id=${id}`)[0];
  const cookie = await operatorCookie(), otherCookie = await operatorCookie(sr25519PairFromSeed(randomBytes(32)));
  const url = '/api/operator/agreement-correction?id='+id;
  const config = {environment:'production' as const,level:'test',token:'prd:test',secret:'fixture',identityKey:randomBytes(32),webhookSecret:'fixture',sandboxColdkeys:new Set<string>()};
  app = createApp({...deps,sumsub:config});
  expect((await call(url,{headers:{cookie}})).status).toBe(409);
  await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey,status,reason,reviewed_agreement_id)
    VALUES('production',${coldkey},'review','identity_name_mismatch',${id})`;
  expect((await call(url,{headers:{cookie:otherCookie}})).status).toBe(409);
  expect((await call(url)).status).toBe(401);
  app = createApp({...deps,sumsub:{...config,environment:'sandbox',sandboxColdkeys:new Set([coldkey])}});
  expect((await call(url,{headers:{cookie}})).status).toBe(409);
  app = createApp({...deps,sumsub:config});
  expect(await (await call(url,{headers:{cookie}})).json()).toEqual({signer_name:DETAILS.signer_name,legal_name:DETAILS.legal_name,individual_operator:false});
  const changed = {correct_application_id:id,hotkey,signer_name:'Erika Anna Muster',legal_name:'Different company',hosting_provider:'Injected host',email:'tampered@example.invalid'};
  const hdr = {...origin,cookie};
  const preview = await (await post('/api/agreement/preview',changed,hdr)).json();
  expect(preview.text).toContain(DETAILS.legal_name); expect(preview.text).toContain(DETAILS.hosting_provider);
  expect(preview.text).not.toContain('Injected host'); expect(preview.text).not.toContain(changed.legal_name);
  const submit = () => post('/api/applications',{...changed,accept:true,agreement_version:preview.version,agreement_sha256:preview.sha256},hdr);
  const response = await Promise.all([submit(),submit()]);
  expect(response.map(r=>r.status).sort()).toEqual([201,409]);
  expect((await call(url,{headers:{cookie}})).status).toBe(409);
  expect((await sql`SELECT agreement_text,agreement_sha256,signed_at,coldkey_signature,signer_name FROM provider_applications WHERE id=${id}`)[0]).toEqual(old);
  const [revision] = await sql`SELECT id,signer_name,email,legal_name FROM provider_applications WHERE id<>${id}`;
  expect(revision).toMatchObject({signer_name:changed.signer_name,email:DETAILS.email,legal_name:DETAILS.legal_name});
  expect((await sql`SELECT detail FROM provider_audit WHERE action='agreement_corrected' AND application_id=${revision.id}`)[0].detail).toBe(id);
  expect(await (await call('/api/operator/verification',{headers:{cookie}})).json()).toMatchObject({action:'recheck',reason:'identity_name_mismatch'});
});

test('wallet challenges are rate-limited and cannot be created cross-origin', async () => {
  expect((await post('/api/operator/challenge',{coldkey},{...origin,origin:'https://elsewhere.test'})).status).toBe(403);
  for (let i=0;i<60;i++) expect((await post('/api/operator/challenge',{coldkey},origin)).status).toBe(200);
  expect((await post('/api/operator/challenge',{coldkey},origin)).status).toBe(429);
});

test('SDK issuance and renewal require the same signed, active coldkey session', async () => {
  const first = await operatorCookie();
  const {sessionBinding} = await (await call('/api/operator/verification',{headers:{cookie:first}})).json();
  expect(sessionBinding).toMatch(/^[0-9a-f]{64}$/);
  const endpoint = '/api/operator/verification';
  expect((await post(endpoint,{sessionBinding},origin)).status).toBe(401);
  const second = await operatorCookie();
  expect((await post(endpoint,{sessionBinding},{...origin,cookie:second})).status).toBe(403);
  expect((await post(endpoint,{sessionBinding},{...origin,cookie:first,origin:'https://example.org'})).status).toBe(403);
  await call('/api/operator/session',{method:'DELETE',headers:{...origin,cookie:first}});
  expect((await post(endpoint,{sessionBinding},{...origin,cookie:first})).status).toBe(401);
});

test('each KYC attempt and each activation require distinct wallet proofs, and all renewals stay bound to the attempt', async () => {
  const {createKycSessions,kycClient,sessionBinding}=await import('../src/kyc-sessions');
  const kyc=createKycSessions(sql,'sandbox','https://provider.test');
  const actor=await proof(), other=await proof(), stranger=await proof(pair);
  await sql`INSERT INTO provider_operator_sessions(digest,coldkey,message,signature,expires_at)
    VALUES(${sha256hex('test session '+actor.message)},${coldkey},${actor.message},${actor.signature},now()+interval '1 hour')`;
  const sign=(message:string)=>({message,vpnAcknowledged:true,signature:u8aToHex(sr25519Sign(new TextEncoder().encode(message),coldPair))});
  const req=new Request('https://provider.test/api/operator/verification',{headers:{
    'x-kitani-peer':'104.16.0.3','cf-ipcountry':'US','cf-connecting-ip':'203.0.113.7','user-agent':'Mozilla/5.0 Firefox/147.0'}});
  expect(kycClient(req)).toMatchObject({ip:'203.0.113.7',country:'US'});
  expect(kycClient(new Request(req,{headers:{'x-kitani-peer':'198.51.100.21','cf-ipcountry':'US','cf-connecting-ip':'203.0.113.7'}})))
    .toMatchObject({ip:'198.51.100.21',country:null});
  await expect(kyc.token(actor,req,{renew:true})).rejects.toHaveProperty('status',403);
  const {message}=await kyc.challenge(actor,req,'start');
  await expect(kyc.token(actor,req,sign(actor.message))).rejects.toHaveProperty('status',403);
  await expect(kyc.token(other,req,sign(message))).rejects.toHaveProperty('status',403);
  await expect(kyc.token(actor,req,{...sign(message),vpnAcknowledged:false})).rejects.toHaveProperty('status',400);
  const responses=await Promise.allSettled([kyc.token(actor,req,sign(message)),kyc.token(actor,req,sign(message))]);
  expect(responses.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  const id=(await kyc.requireActive(actor,req)).id;
  const [row]=await sql`SELECT session_binding,country,host(client_ip) AS ip,vpn_ack_version FROM provider_kyc_attempts WHERE id=${id}`;
  expect(row).toMatchObject({session_binding:sessionBinding(actor),country:'US',ip:'203.0.113.7',vpn_ack_version:'network-guidance-v1'});
  await expect(kyc.token(other,req,{renew:true})).rejects.toHaveProperty('status',403);
  await expect(kyc.token(stranger,req,{renew:true})).rejects.toHaveProperty('status',403);
  await expect(kyc.token(actor,req,{renew:true})).rejects.toHaveProperty('status',429);
  await sql`UPDATE provider_kyc_attempts SET last_token_at=now()-interval '5 minutes' WHERE id=${id}`;
  expect(await kyc.token(actor,req,{renew:true})).toBe(id);
  await expect(kyc.challenge(actor,req,'activate')).rejects.toHaveProperty('status',409);
  await sql`UPDATE provider_sumsub_enrollments SET status='review',reason='awaiting_activation' WHERE external_user_id=${id}`;
  const activate=sign((await kyc.challenge(actor,req,'activate')).message);
  const grant=async()=>true;
  await expect(kyc.activate(actor,req,sign(message),grant)).rejects.toHaveProperty('status',403);
  await expect(kyc.activate(other,req,activate,grant)).rejects.toHaveProperty('status',403);
  // Approval may arrive after login expiry. A new login cannot renew or reuse the old
  // activation proof, but its fresh coldkey signature activates the same applicant.
  await sql`UPDATE provider_operator_sessions SET expires_at=now() WHERE message=${actor.message}`;
  await sql`UPDATE provider_kyc_attempts SET expires_at=now() WHERE id=${id}`;
  expect(await kyc.activationAction(other)).toBe('activate');
  await expect(kyc.token(other,req,{renew:true})).rejects.toHaveProperty('status',409);
  await expect(kyc.activate(other,req,activate,grant)).rejects.toHaveProperty('status',403);
  const fresh=sign((await kyc.challenge(other,req,'activate')).message);
  expect(await kyc.activate(other,req,fresh,grant)).toEqual({ok:true});
  await expect(kyc.activate(actor,req,activate,grant)).rejects.toHaveProperty('status',409);
});

test('post-KYC review requires a rapid combined country and browser change on the same signed session',async()=>{
  const {createKycSessions,sessionBinding}=await import('../src/kyc-sessions');
  const kyc=createKycSessions(sql,'production','https://provider.test'),actor=await proof();
  const [e]=await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey,status) VALUES('production',${coldkey},'approved') RETURNING external_user_id`;
  await sql`INSERT INTO provider_kyc_attempts(id,environment,coldkey,session_binding,expires_at,activated_at)
    VALUES(${e.external_user_id},'production',${coldkey},${sessionBinding(actor)},now()+interval '1 hour',now())`;
  const req=(browser:string,country:string,ip:string)=>new Request('https://provider.test/api/operator',{headers:{
    'x-kitani-peer':'104.16.0.3','cf-ipcountry':country,'cf-connecting-ip':ip,'user-agent':browser}});
  await kyc.observe(actor,req('Firefox/147.0','US','203.0.113.6'));
  await kyc.observe(actor,req('Firefox/147.0','CA','198.51.100.21'));
  expect((await sql`SELECT status FROM provider_sumsub_enrollments WHERE coldkey=${coldkey}`)[0].status).toBe('approved');
  await expect(kyc.observe(actor,req('Chrome/145.0','BR','192.0.2.7'))).rejects.toHaveProperty('status',403);
  expect((await sql`SELECT reason FROM provider_sumsub_enrollments WHERE coldkey=${coldkey}`)[0].reason).toBe('session_reverification_required');
});

test('paid-attempt budgets survive new sessions and application restarts; a held applicant cannot start over',async()=>{
  const {createKycSessions}=await import('../src/kyc-sessions');
  const req=new Request('https://provider.test/api/operator/verification',{headers:{'x-kitani-peer':'198.51.100.48'}});
  async function begin() {
    const kyc=createKycSessions(sql,'sandbox','https://provider.test');
    const actor=await proof(),{message}=await kyc.challenge(actor,req,'start');
    return kyc.token(actor,req,{message,vpnAcknowledged:true,signature:u8aToHex(sr25519Sign(new TextEncoder().encode(message),coldPair))});
  }
  await begin();
  await sql`UPDATE provider_kyc_attempts SET expires_at=now()-interval '1 second' WHERE coldkey=${coldkey}`;
  await begin();
  await sql`UPDATE provider_kyc_attempts SET expires_at=now()-interval '1 second' WHERE coldkey=${coldkey}`;
  await expect(begin()).rejects.toHaveProperty('status',429);
  await sql`UPDATE provider_sumsub_enrollments SET status='review',reason='risky_session_continuation' WHERE coldkey=${coldkey}`;
  await expect(begin()).rejects.toHaveProperty('status',409);
  expect((await sql`SELECT count(*)::int AS n FROM provider_kyc_activity WHERE stage='started' AND coldkey=${coldkey}`)[0].n).toBe(2);
});

test('activity is reviewer-only, scoped to one subject, and expires after review', async()=>{
  const path='/api/admin/fraud-activity', lookup=path+'?coldkey='+coldkey;
  expect((await call(lookup)).status).toBe(401);
  const cookie=await adminCookie(), headers={cookie};
  expect((await call(lookup+'&account=other',{headers})).status).toBe(400);
  const attempt=crypto.randomUUID();
  const add=async(type:string, device:string|null, country:string|null, owner=coldkey)=>{
    const [row]=await sql`INSERT INTO kitani_fraud_events(event_type,coldkey,device_id,country,correlation_id)
      VALUES(${type},${owner},${device},${country},${attempt}) RETURNING id::text`;
    return row.id;
  };
  await add('handoff_created','desktop','US');
  const other=await add('kyc_link_preview',null,null,sibling);
  const first=await add('handoff_claimed','phone','CA');
  await add('kyc_link_preview',null,null);
  const last=await add('handoff_claimed','phone','CA');
  const timeline=async()=>(await (await call(lookup,{headers})).json()).events;
  const events=await timeline();
  expect(events.find((e:any)=>e.id===last).risk_labels).toEqual(['preview_then_device_change','preview_then_country_change']);
  expect(events.find((e:any)=>e.id===first).risk_labels).toEqual([]);
  expect(events.some((e:any)=>e.id===other)).toBe(false);
  const review=(id:string,h=headers)=>post(path+'/review',{coldkey,through_id:id},h);
  expect((await review(last)).status).toBe(403);
  const auth={cookie,'x-kitani-admin':'1'};
  expect(await (await review(other,auth)).json()).toEqual({reviewed:0});
  expect(await (await review(last,auth)).json()).toEqual({reviewed:4});
  expect(await (await review(last,auth)).json()).toEqual({reviewed:0});
  await sql`UPDATE kitani_fraud_events SET reviewed_at=now()-interval '73 hours' WHERE id=${last}`;
  await sql`UPDATE kitani_fraud_events SET observed_at=now()-interval '31 days' WHERE id=${other}`;
  expect((await timeline()).some((e:any)=>e.id===last)).toBe(false);
  await app.purgeExpired();
  expect(await sql`SELECT id FROM kitani_fraud_events WHERE id IN (${last},${other})`).toHaveLength(0);
});

test('account activity pages are bounded and optional prefix enrichment uses current longest match',async()=>{
  const account='user_'+crypto.randomUUID(), cookie=await adminCookie();
  await sql`INSERT INTO kitani_network_prefixes(network,country,isp,expires_at) VALUES
    ('2001:db8::/32','US','fixture',now()+interval '1 hour'),('2001:db8:1::/48','CA','specific',now()+interval '1 hour'),
    ('2001:db8:1::1/128','FR','expired',now()-interval '1 hour') ON CONFLICT DO NOTHING`;
  try{
    await sql`INSERT INTO kitani_fraud_events(account_id,event_type,client_ip)
      SELECT ${account},'login','2001:db8:1::1'::inet FROM generate_series(1,51)`;
    const page=async(after='')=>(await (await call('/api/admin/fraud-activity?account='+account+after,{headers:{cookie}})).json());
    const first=await page();expect(first.events).toHaveLength(50);
    expect(first.events[0]).toMatchObject({country:'CA',isp:'specific',network_risk:null});
    const last=await page('&before='+first.next_before);
    expect(last.events).toHaveLength(1);expect(last.next_before).toBe(null);
    expect(last.events[0].id).not.toBe(first.events[49].id);
  }finally{
    await sql`DELETE FROM kitani_network_prefixes WHERE network IN ('2001:db8::/32','2001:db8:1::/48','2001:db8:1::1/128')`;
  }
});

test('KYC preview requests log observed origin and skip pairing, SDK issuance and wallet access',async()=>{
  const {sanitizeIngress}=await import('../src/provider-ingress');
  const request=new Request('https://provider.test/api/kyc-mobile/token',{method:'POST',headers:{
    'user-agent':'TelegramBot','origin':'https://kitani.ai','x-kitani-mobile':'1',referer:'https://t.me/a?private=value',
    'x-kitani-peer':'104.16.0.3','cf-connecting-ip':'203.0.113.3','cf-ipcountry':'US','cf-asn':'13335',
  }});
  sanitizeIngress(request,'198.51.100.21',false);
  const res=await app.fetch(request);
  expect(res.status).toBe(204);
  expect(res.headers.get('set-cookie')).toBeNull();
  const [event]=await sql`SELECT event_type,risk_labels,coldkey,device_id,host(client_ip) AS ip,country,asn,referrer
    FROM public.kitani_fraud_events WHERE event_type='kyc_link_preview' ORDER BY id DESC LIMIT 1`;
  expect(event).toMatchObject({risk_labels:['telegram_preview'],coldkey:null,device_id:null,ip:'198.51.100.21',country:null,asn:null,referrer:'https://t.me'});
  const [e]=await sql`SELECT count(*)::int AS n FROM provider_kyc_attempts`;
  expect(e.n).toBe(0);
});

test('only a returned Kitani-issued device cookie links two signed wallet sessions',async()=>{
  const start=await post('/api/operator/challenge',{coldkey},origin);
  const device=start.headers.getSetCookie().find(c=>c.startsWith('__Host-kitani_fraud_device='))!.split(';')[0];
  async function signIn(cookie:string) {
    const login=await post('/api/operator/session',await proof(),{...origin,cookie});
    expect(login.status).toBe(200);
    const [event]=await sql`SELECT device_id,session_id FROM public.kitani_fraud_events WHERE coldkey=${coldkey} AND event_type='coldkey_authenticated' ORDER BY id DESC LIMIT 1`;
    return event;
  }
  const first=await signIn(device),second=await signIn(device);
  expect(first.device_id).toMatch(/^[a-f0-9]{64}$/);
  expect(second.device_id).toBe(first.device_id);
  expect(second.session_id).not.toBe(first.session_id);
  expect((await signIn(device+'x')).device_id).toBeNull();
});

test('one-use manual exception requires both agreements and the same registered operator',async()=>{
  await verify(coldkey);
  const c=await operatorCookie();
  const [audit]=await sql`INSERT INTO provider_audit(actor,action) VALUES('test','exception') RETURNING id`;
  await sql`INSERT INTO provider_zdr_exceptions(audit_id,hotkey,coldkey) VALUES(${audit.id},${hotkey},${coldkey})`;
  const d=await (await dashboard(c)).json();
  expect(d.live_sumsub_approved).toBe(false);
  expect(d.miners.filter((m:any)=>m.manual_exception).map((m:any)=>m.hotkey)).toEqual([hotkey]);
  expect((await toggle(c,hotkey,true)).status).toBe(409);
  expect((await signedApplication()).status).toBe(201);
  expect((await toggle(c,hotkey,true)).status).toBe(409);
  expect((await terms(c)).status).toBe(200);
  expect((await toggle(c,sibling,true)).status).toBe(403);
  owners.set(hotkey,sibling);
  expect((await toggle(c,hotkey,true)).status).toBe(403);
  owners.set(hotkey,coldkey);
  await sql`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${hotkey},${coldkey},false)`;
  expect((await toggle(c,hotkey,true)).status).toBe(200);
  expect(await sql`SELECT * FROM provider_pending_zdr`).toHaveLength(0);
  expect((await toggle(c,hotkey,false)).status).toBe(200);
  expect((await toggle(c,hotkey,true)).status).toBe(403);
});

test('database rejects manual exceptions without consent or after a suspension',async()=>{
  await verify(coldkey);
  const [audit]=await sql`INSERT INTO provider_audit(actor,action) VALUES('test','exception') RETURNING id`;
  await sql`INSERT INTO provider_zdr_exceptions(audit_id,hotkey,coldkey) VALUES(${audit.id},${hotkey},${coldkey})`;
  const enable=async()=>await sql`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${hotkey},${coldkey},true)`;
  await expect(enable()).rejects.toThrow('Live Sumsub');
  expect((await signedApplication()).status).toBe(201);
  await expect(enable()).rejects.toThrow('Live Sumsub');
  expect((await terms(await operatorCookie())).status).toBe(200);
  await sql`INSERT INTO provider_identity_bans(coldkey,reviewed_by,reason) VALUES(${coldkey},'reviewer','test')`;
  await expect(enable()).rejects.toThrow('Live Sumsub');
  await sql`DELETE FROM provider_identity_bans WHERE coldkey=${coldkey}`;
  await sql`UPDATE provider_zdr_exceptions SET revoked_at=now() WHERE audit_id=${audit.id}`;
  await expect(enable()).rejects.toThrow('Live Sumsub');
});

test('support-reviewed name correction preserves the original registration without granting ownership',async()=>{
  const {id}=await (await signedApplication()).json();
  const cookie=await operatorCookie(), hdr={...origin,cookie};
  owners.clear();
  app=createApp({...deps,sumsub:{environment:'production',level:'test',token:'prd:test',secret:'fixture',identityKey:randomBytes(32),webhookSecret:'fixture',sandboxColdkeys:new Set<string>()}});
  await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey,status,reason,reviewed_agreement_id)
    VALUES('production',${coldkey},'review','identity_name_mismatch',${id})`;
  const changed={correct_application_id:id,hotkey,signer_name:'Full Legal Name'};
  const preview='/api/agreement/preview';
  expect((await post(preview,changed,hdr)).status).toBe(403);
  await sql`INSERT INTO provider_audit(actor,action,application_id) VALUES('support','agreement_correction_requested',${id})`;
  expect(await (await call('/api/operator/verification',{headers:{cookie}})).json()).toMatchObject({action:'correct_agreement',original_hotkey:hotkey});
  expect((await post(preview,{...changed,hotkey:sibling},hdr)).status).toBe(403);
  const pv=await (await post(preview,changed,hdr)).json();
  const body={...changed,accept:true,agreement_version:pv.version,agreement_sha256:pv.sha256};
  expect((await post('/api/applications',{...body,hotkey:sibling},hdr)).status).toBe(403);
  expect((await post('/api/applications',body,hdr)).status).toBe(201);
  expect((await post('/api/applications',body,hdr)).status).toBe(409);
  expect(await (await dashboard(cookie)).json()).toMatchObject({miners:[],verification_status:'unverified'});
});
