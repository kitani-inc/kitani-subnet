import { SQL } from 'bun';
import { beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cryptoWaitReady, encodeAddress, sr25519PairFromSeed, sr25519Sign } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { ADMIN_PAGE, createApp, renderAgreement, type Deps } from '../src/app';
import { Challenges, LoginLinks, Sessions, Vault } from '../src/crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required (a disposable test database)');
const sql = new SQL(url);
const root = join(import.meta.dir, '..');
const ADMIN = 'admin@example.com';
const sent: { to: string; subject: string; text: string }[] = [];

let app: ReturnType<typeof createApp>, deps: Deps, pair: any, hotkey: string, registered: boolean | null = true;
const leaderboard = { epoch: { current: 10, last_closed: 9 }, miners: [] as any[] };
beforeAll(async () => {
  await cryptoWaitReady();
  pair = sr25519PairFromSeed(randomBytes(32)); hotkey = encodeAddress(pair.publicKey, 42);
  await sql.unsafe(readFileSync(join(root, '../gateway/schema/100-subnet.sql'), 'utf8'));
  await sql.unsafe(readFileSync(join(root, '../gateway/schema/101-subnet-zdr.sql'), 'utf8'));
  await sql.unsafe(readFileSync(join(root, 'schema/103-provider.sql'), 'utf8'));
  const key = randomBytes(32);
  app = createApp(deps = { sql, agreement: readFileSync(join(root, 'agreement/v2.md'), 'utf8'), challenges: new Challenges(key), vault: new Vault(randomBytes(32)),
    sessions: new Sessions(key), links: new LoginLinks(), mail: async (to, subject, text) => { sent.push({ to, subject, text }); },
    baseUrl: 'https://provider.test', adminEmails: [ADMIN],
    walletMiners: async address => address === hotkey ? [{hotkey, uid: 0}] : [],
    gateway: async () => leaderboard, registered: async () => registered, publicDir: join(root, 'public') });
});
beforeEach(async () => {
  await sql`TRUNCATE provider_audit, provider_documents, provider_applications, subnet_zdr_providers, subnet_checks`;
  leaderboard.miners = []; sent.length = 0; registered = true; deps.maxQueuedDocBytes = undefined;
});

const call = (path: string, init: RequestInit = {}) => app.fetch(new Request('http://provider.test' + path, init));
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9', ...headers }, body: JSON.stringify(body) });
const DETAILS = { legal_name: 'Example GmbH', entity: 'a limited company under the laws of Germany', registration_number: 'HRB 1',
  address: 'Hauptstr. 1, Berlin', email: 'ops@example.com', hosting_provider: 'RunPod', models: 'qwen/qwen3.8-27b-uncensored',
  signer_name: 'Erika Muster', signer_title: 'Director' };
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(200)]);

async function signedApplication(over: Record<string, unknown> = {}) {
  const { message } = await (await call('/api/challenge?hotkey=' + hotkey)).json();
  const signature = u8aToHex(sr25519Sign(new TextEncoder().encode(message), pair));
  return post('/api/applications', { hotkey, message, signature, ...DETAILS, accept: true, agreement_version: 'v2', ...over });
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

test('apply: hotkey signature, signed agreement, ID upload, then the account shows it under review', async () => {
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
  expect(acct.zdr).toMatchObject({ approved: false, application: { status: 'pending_review' } });
  expect(JSON.stringify(acct)).not.toContain('Example GmbH');                                       // no personal data in public view
});

test('a signature by another key or over another message is refused', async () => {
  const other = sr25519PairFromSeed(randomBytes(32));
  const { message } = await (await call('/api/challenge?hotkey=' + hotkey)).json();
  const bad = u8aToHex(sr25519Sign(new TextEncoder().encode(message), other));
  expect((await post('/api/applications', { hotkey, message, signature: bad, ...DETAILS, accept: true, agreement_version: 'v2' })).status).toBe(400);
  const forged = message.replace(/\|[0-9]+\|/, '|99999999999999|');
  const sig = u8aToHex(sr25519Sign(new TextEncoder().encode(forged), pair));
  expect((await post('/api/applications', { hotkey, message: forged, signature: sig, ...DETAILS, accept: true, agreement_version: 'v2' })).status).toBe(400);
  expect((await signedApplication({ accept: false })).status).toBe(400);
});

test('admin: email sign-in link only for the allowed address; approve turns on ZDR routing; documents open and are logged', async () => {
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
  expect([...await sql`SELECT enabled FROM subnet_zdr_providers WHERE hotkey=${hotkey}`] as any[]).toEqual([{ enabled: true }]);
  expect((await (await call('/api/account?hotkey=' + hotkey)).json()).zdr.approved).toBe(true);
  expect(sent.pop()).toMatchObject({ to: 'ops@example.com', subject: 'Your Kitani ZDR application is approved' });

  expect((await post(`/api/admin/applications/${id}/decision`, { decision: 'revoke' }, { cookie, 'x-kitani-admin': '1' })).status).toBe(200);
  expect([...await sql`SELECT enabled FROM subnet_zdr_providers WHERE hotkey=${hotkey}`] as any[]).toEqual([{ enabled: false }]);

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
  expect(await r.text()).toContain('Become a ZDR provider');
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
  expect(r.status).toBe(400); expect((await r.json()).error).toContain('not registered');
  registered = null;
  expect((await signedApplication()).status).toBe(503);
  expect((await sql`SELECT count(*)::int AS n FROM provider_applications`)[0].n).toBe(0);
});

test('identity uploads stop when the review queue is full', async () => {
  deps.maxQueuedDocBytes = JPEG.length * 3;                          // room for one application (front + selfie)
  const first = await (await signedApplication()).json();
  expect((await uploadId(first.id, first.upload_token)).status).toBe(200);
  await sql`UPDATE provider_applications SET hotkey=${encodeAddress(randomBytes(32), 42)} WHERE id=${first.id}`;   // a second applicant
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
