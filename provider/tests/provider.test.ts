import { SQL } from 'bun';
import { beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cryptoWaitReady, encodeAddress, sr25519PairFromSeed, sr25519Sign } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { ADMIN_PAGE, createApp, renderAgreement, type Deps } from '../src/app';
import { LoginLinks, Sessions, Vault } from '../src/crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required (a disposable test database)');
const sql = new SQL(url);
const root = join(import.meta.dir, '..');
const ADMIN = 'admin@example.com';
const sent: { to: string; subject: string; text: string }[] = [];

let app: ReturnType<typeof createApp>, deps: Deps, pair: any, hotkey: string, coldkey: string, coldPair: any, sibling: string, registered: boolean | null = true;
const owners = new Map<string,string>();
const leaderboard = { epoch: { current: 10, last_closed: 9 }, miners: [] as any[] };
beforeAll(async () => {
  await cryptoWaitReady();
  coldPair = sr25519PairFromSeed(randomBytes(32)); coldkey = encodeAddress(coldPair.publicKey, 42);
  sibling = encodeAddress(randomBytes(32),42);
  pair = sr25519PairFromSeed(randomBytes(32)); hotkey = encodeAddress(pair.publicKey, 42);
  await sql.unsafe(readFileSync(join(root, '../gateway/schema/100-subnet.sql'), 'utf8'));
  await sql.unsafe(readFileSync(join(root, '../gateway/schema/101-subnet-zdr.sql'), 'utf8'));
  await sql.unsafe(readFileSync(join(root, 'schema/103-provider.sql'), 'utf8'));
  await sql.unsafe(readFileSync(join(root, '../gateway/schema/104-coldkey-zdr.sql'), 'utf8'));
  await sql.unsafe(readFileSync(join(root, 'schema/104-provider-coldkeys.sql'), 'utf8'));
  const key = randomBytes(32);
  app = createApp(deps = { sql, agreement: readFileSync(join(root, 'agreement/v3.md'), 'utf8'),
    managementAgreement: readFileSync(join(root,'agreement/coldkey-v1.md'),'utf8'),
    ownerOf: async h => { if (registered === null) throw Error('registry offline'); return registered && owners.get(h) || null; },
    ownedMiners: async c => [...owners].filter(([,owner]) => owner === c).map(([h],uid) => ({hotkey:h,uid})), vault: new Vault(randomBytes(32)),
    sessions: new Sessions(key), links: new LoginLinks(), mail: async (to, subject, text) => { sent.push({ to, subject, text }); },
    baseUrl: 'https://provider.test', adminEmails: [ADMIN],
    walletMiners: async address => address === hotkey ? [{hotkey, uid: 0}] : [],
    gateway: async () => leaderboard, registered: async () => registered, publicDir: join(root, 'public') });
});
beforeEach(async () => {
  await sql`TRUNCATE provider_audit, provider_documents, provider_applications, subnet_zdr_legacy_migration, subnet_zdr_providers, subnet_zdr_coldkeys, provider_operator_agreements, provider_operator_sessions, provider_operator_challenges, subnet_checks`;
  app = createApp(deps); owners.clear(); owners.set(hotkey,coldkey); owners.set(sibling,coldkey);
  leaderboard.miners = []; sent.length = 0; registered = true; deps.maxQueuedDocBytes = undefined;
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
  return {coldkey, message, signature};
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
async function uploadId(id: string, token: string, files: Record<string, Uint8Array> = { id_front: JPEG, selfie: JPEG }) {
  const f = new FormData(); f.set('token', token); f.set('document_type', 'passport');
  for (const [k, v] of Object.entries(files)) f.set(k, new Blob([v as BlobPart]), k + '.jpg');
  return call(`/api/applications/${id}/documents`, { method: 'POST', body: f });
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

test('apply: coldkey session, signed agreement, ID upload, then only the signed-in operator sees the review status', async () => {
  const r = await signedApplication();
  expect(r.status).toBe(201);
  const { id, upload_token, agreement_sha256 } = await r.json();
  const [row] = await sql`SELECT status, agreement_sha256, signed_ip FROM provider_applications WHERE id=${id}`;
  expect(row).toMatchObject({ status: 'awaiting_id', agreement_sha256, signed_ip: '203.0.113.9' });

  expect((await uploadId(id, 'wrong-token')).status).toBe(403);
  expect((await uploadId(id, upload_token, { id_front: JPEG })).status).toBe(400);                 // selfie missing
  expect((await uploadId(id, upload_token, { id_front: new Uint8Array([1, 2, 3, 4]), selfie: JPEG })).status).toBe(400); // not an image
  expect((await uploadId(id, upload_token)).status).toBe(200);
  expect((await uploadId(id, upload_token)).status).toBe(403);                                      // token is single-use

  const [doc] = await sql`SELECT ciphertext FROM provider_documents WHERE application_id=${id} AND kind='id_front'`;
  expect(Buffer.from(doc.ciphertext).includes(Buffer.from(JPEG.subarray(4, 40)))).toBe(false);      // encrypted at rest

  const acct = await (await call('/api/account?hotkey=' + hotkey)).json();
  expect(acct.zdr).toEqual({approved:false,enabled:false});
  expect((await (await dashboard(await operatorCookie())).json()).verification_status).toBe('pending_review');
  expect(JSON.stringify(acct)).not.toContain('Example GmbH');                                       // no personal data in public view
});

test('a signature by another key or over another message is refused', async () => {
  const other = sr25519PairFromSeed(randomBytes(32));
  const {message} = await proof();
  const bad = u8aToHex(sr25519Sign(new TextEncoder().encode(message), other));
  expect((await post('/api/operator/session', {coldkey, message, signature: bad},origin)).status).toBe(403);
  const forged = message+'tampered';
  const sig = u8aToHex(sr25519Sign(new TextEncoder().encode(forged), pair));
  expect((await post('/api/operator/session', {coldkey, message:forged, signature:sig},origin)).status).toBe(403);
  expect((await signedApplication({ accept: false })).status).toBe(400);
});

test('admin: email sign-in link only for the allowed address; approve verifies the coldkey with all switches off; documents open and are logged', async () => {
  const { id, upload_token } = await (await signedApplication()).json();
  await uploadId(id, upload_token);

  expect((await call('/api/admin/applications')).status).toBe(401);
  expect((await post('/api/admin/login', { email: 'someone@example.com' })).status).toBe(200);   // same answer, no email
  expect(sent).toHaveLength(0);
  expect((await post('/api/admin/session', { token: 'made-up' })).status).toBe(403);
  await post('/api/admin/login', { email: ADMIN });
  const link = sent.pop()!;
  expect(link.to).toBe(ADMIN);
  const token = link.text.match(/#login=([A-Za-z0-9_-]+)/)![1];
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
  expect((await post(`/api/admin/applications/${id}/decision`, { decision: 'approve' }, { cookie, 'x-kitani-admin': '1' })).status).toBe(200);
  expect([...await sql`SELECT status,verification_method FROM subnet_zdr_coldkeys WHERE coldkey=${coldkey}`]).toEqual([{status:'verified',verification_method:'manual'}]);
  expect((await (await call('/api/account?hotkey=' + hotkey)).json()).zdr.approved).toBe(false);
  expect(sent.pop()).toMatchObject({ to: 'ops@example.com', subject: 'Your Kitani ZDR application is approved' });

  expect((await post(`/api/admin/applications/${id}/decision`, { decision: 'revoke' }, { cookie, 'x-kitani-admin': '1' })).status).toBe(200);
  expect((await sql`SELECT status FROM subnet_zdr_coldkeys WHERE coldkey=${coldkey}`)[0].status).toBe('revoked');

  const actions = (await sql`SELECT action FROM provider_audit ORDER BY id`).map((r: any) => r.action);
  expect(actions).toEqual(expect.arrayContaining(['login_denied', 'login_link_sent', 'login', 'view_application', 'view_document', 'approve', 'revoke']));
});

test('a second application for an approved hotkey is refused; documents are purged after retention', async () => {
  const { id, upload_token } = await (await signedApplication()).json();
  await uploadId(id, upload_token);
  const cookie = await adminCookie();
  await post(`/api/admin/applications/${id}/decision`, { decision: 'approve' }, { cookie, 'x-kitani-admin': '1' });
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

test('identity uploads stop when the review queue is full', async () => {
  deps.maxQueuedDocBytes = JPEG.length * 3;                          // room for one application (front + selfie)
  const first = await (await signedApplication()).json();
  expect((await uploadId(first.id, first.upload_token)).status).toBe(200);
  await sql`UPDATE provider_applications SET coldkey=${encodeAddress(randomBytes(32),42)},hotkey=${encodeAddress(randomBytes(32),42)} WHERE id=${first.id}`;
  const second = await (await signedApplication()).json();
  const r = await uploadId(second.id, second.upload_token);
  expect(r.status).toBe(503);
  expect((await sql`SELECT status FROM provider_applications WHERE id=${second.id}`)[0].status).toBe('awaiting_id');
  expect((await sql`SELECT count(*)::int AS n FROM provider_documents WHERE application_id=${second.id}`)[0].n).toBe(0);
});

test('applications left unreviewed for 60 days are withdrawn and their documents purged', async () => {
  const { id, upload_token } = await (await signedApplication()).json();
  await uploadId(id, upload_token);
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
const terms = (cookie: string) => post('/api/operator/agreement',{version:'coldkey-v1',accepted:true},{cookie,...origin});
const dashboard = (cookie: string) => call('/api/operator',{headers:{cookie}});
async function verify(cold: string) {
  await sql`INSERT INTO subnet_zdr_coldkeys(coldkey,status,verification_method,verification_source) VALUES(${cold},'verified','manual','test')`;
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
  expect((await toggle(a,hotkey,true)).status).toBe(403);
  await verify(coldkey); await verify(other);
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
  expect(view.miners).toEqual([{hotkey,uid:0,enabled:true,blocked:false},{hotkey:sibling,uid:1,enabled:false,blocked:false}]);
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
  await sql`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${hotkey},${coldkey},true),(${sibling},${other},true)`;
  const body = {note:'review withdrawn'}, path = '/api/admin/coldkeys/'+coldkey+'/revoke';
  expect((await post(path,body,{cookie:await operatorCookie(),...origin})).status).toBe(401);
  const cookie = await adminCookie();
  expect(await (await post(path,body,{cookie,'x-kitani-admin':'1'})).json()).toEqual({ok:true,disabled:1});
  expect((await sql`SELECT enabled FROM subnet_zdr_providers WHERE hotkey=${sibling}`)[0].enabled).toBe(true);
  expect((await toggle(await operatorCookie(),hotkey,true)).status).toBe(403);
});

test('v2 uploads and signed originals survive; legacy approval only enables the signed hotkey', async () => {
  const {id, upload_token} = await (await signedApplication()).json();
  const v2 = readFileSync(join(root,'agreement/v2.md'),'utf8');
  await sql`UPDATE provider_applications SET agreement_version='v2',agreement_text=${v2},coldkey=NULL,coldkey_message=NULL,
    coldkey_signature=NULL,hotkey_message='original challenge',hotkey_signature='original signature' WHERE id=${id}`;
  expect((await uploadId(id,upload_token)).status).toBe(200);
  const admin = await adminCookie();
  expect((await post('/api/admin/applications/'+id+'/decision',{decision:'approve'},{cookie:admin,'x-kitani-admin':'1'})).status).toBe(409);
  expect((await post('/api/admin/applications/'+id+'/decision',{decision:'approve',confirmed_coldkey:coldkey},{cookie:admin,'x-kitani-admin':'1'})).status).toBe(200);
  const [app] = await sql`SELECT hotkey_signature,agreement_text,coldkey FROM provider_applications WHERE id=${id}`;
  expect(app).toEqual({hotkey_signature:'original signature',agreement_text:v2,coldkey});
  const c = await operatorCookie();
  expect((await (await dashboard(c)).json()).miners.map((m:any)=>m.enabled)).toEqual([true,false]);
  expect((await toggle(c,sibling,true)).status).toBe(409);
});

test('application approval cannot follow a transferred hotkey, overwrite revocation, or revoke a different verification source', async () => {
  const {id,upload_token} = await (await signedApplication()).json();
  await uploadId(id,upload_token);
  const admin = await adminCookie();
  const decide = (decision:string) => post('/api/admin/applications/'+id+'/decision',{decision},{cookie:admin,'x-kitani-admin':'1'});
  owners.set(hotkey,encodeAddress(randomBytes(32),42));
  expect((await decide('approve')).status).toBe(409);
  expect((await sql`SELECT coldkey FROM subnet_zdr_coldkeys`).length).toBe(0);
  owners.set(hotkey,coldkey);
  await verify(coldkey);
  await sql`UPDATE subnet_zdr_coldkeys SET status='revoked' WHERE coldkey=${coldkey}`;
  expect((await decide('approve')).status).toBe(409);
  expect((await (await dashboard(await operatorCookie())).json()).verification_status).toBe('revoked');
  // Simulate independent approval by another reviewer with a different source record.
  await sql`UPDATE subnet_zdr_coldkeys SET status='verified' WHERE coldkey=${coldkey}`;
  expect((await decide('approve')).status).toBe(200);
  expect((await decide('revoke')).status).toBe(409);
  expect((await sql`SELECT status FROM subnet_zdr_coldkeys WHERE coldkey=${coldkey}`)[0].status).toBe('verified');
});

test('wallet challenges are rate-limited and cannot be created cross-origin', async () => {
  expect((await post('/api/operator/challenge',{coldkey},{...origin,origin:'https://elsewhere.test'})).status).toBe(403);
  for (let i=0;i<60;i++) expect((await post('/api/operator/challenge',{coldkey},origin)).status).toBe(200);
  expect((await post('/api/operator/challenge',{coldkey},origin)).status).toBe(429);
});
