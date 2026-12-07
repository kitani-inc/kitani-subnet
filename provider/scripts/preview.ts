// Local UI preview: serves public/ with canned API responses. No database, gateway or mail.
// Run `bun run preview`, then open http://localhost:8193 (admin: http://localhost:8193/admin#login=preview).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { encodeAddress } from '@polkadot/util-crypto';
import { verifyHotkeySignature } from '../src/crypto';

const publicDir = join(import.meta.dir, '../public');
const agreement = readFileSync(join(import.meta.dir, '../agreement/v3.md'), 'utf8');
const terms = readFileSync(join(import.meta.dir, '../agreement/coldkey-v1.md'), 'utf8');
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const MODEL = 'qwen/qwen3.8-27b-uncensored';
const HOTKEYS = ['5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty', '5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy'];
const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml' };

const applications = [
  { id: 'a1', status: 'pending_review', legal_name: 'Example GmbH', email: 'ops@example.com', hotkey: HOTKEYS[0], hosting_provider: 'RunPod', zdr_enabled: false, created_at: ago(300), id_submitted_at: ago(240) },
  { id: 'a2', status: 'approved', legal_name: 'Erika Muster', email: 'erika@example.org', hotkey: HOTKEYS[1], hosting_provider: 'Own hardware', zdr_enabled: true, created_at: ago(4000), id_submitted_at: ago(3900) },
  { id: 'a3', status: 'awaiting_id', legal_name: 'Northwind Compute Ltd', email: 'legal@northwind.example', hotkey: HOTKEYS[0].replace('5FH', '5Gr'), hosting_provider: 'Hetzner', zdr_enabled: false, created_at: ago(90), id_submitted_at: null },
];
const detail = (a: (typeof applications)[number]) => ({ ...a, registered_coldkey: existingColdkey, entity: 'a limited company under the laws of Germany', registration_number: 'HRB 123456',
  address: 'Hauptstr. 1, 10115 Berlin, Germany', models: MODEL, signer_name: 'Erika Muster', signer_title: 'Director', signed_at: a.created_at, signed_ip: '203.0.113.9',
  agreement_version: 'v2', agreement_sha256: 'b'.repeat(64), hotkey_message: `kitani-provider:${a.hotkey}:1764842000`, hotkey_signature: '0x' + 'ab'.repeat(64),
  id_document_type: a.id_submitted_at ? 'passport' : null, agreement_text: agreement, reviewed_at: a.status === 'approved' ? ago(3000) : null, reviewed_by: 'admin@example.com', review_note: '' });
const placeholder = (label: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400"><rect width="640" height="400" fill="#1b1c1f"/><text x="320" y="210" fill="#8a8f98" font-family="sans-serif" font-size="28" text-anchor="middle">${label}</text></svg>`;

function account(hotkey: string) {
  if (!/^5[1-9A-HJ-NP-Za-km-z]{47}$/.test(hotkey)) return json({ error: 'That is not a valid hotkey address.' }, 400);
  if (hotkey.startsWith('5New')) return json({ hotkey, registered: false, miner: null, zdr: { approved: false, application: null }, epoch: { last_closed: 412 }, liveness_24h: { ok: 0, total: 0 }, checks: [] });
  return json({ hotkey, registered: true, epoch: { current: 413, last_closed: 412 },
    miner: { online: true, epoch_requests: 18432, last_weight: 0.0731, last_uptime: 0.98, models: [MODEL, 'z-ai/glm-5.3'], tier: 'open', online_since: ago(5 * 60), last_gated: false },
    zdr: { approved: false, application: null }, liveness_24h: { ok: 286, total: 288 },
    checks: [
      { at: ago(12), kind: 'spot', model: MODEL, ok: true, gates_epoch: false, reason: null },
      { at: ago(84), kind: 'recheck', model: MODEL, ok: true, gates_epoch: false, reason: null },
      { at: ago(190), kind: 'admission', model: 'z-ai/glm-5.3', ok: false, gates_epoch: false, reason: 'spread_mismatch: 0.41 > 0.12' },
      { at: ago(300), kind: 'admission', model: MODEL, ok: true, gates_epoch: false, reason: null },
    ] });
}

// The local fixtures give the first dev account (Alice) one enabled and one disabled hotkey.
// Any other proving coldkey starts unverified, so the full application can be previewed.
const existingColdkey = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const previewMiners = (coldkey: string) => (coldkey === existingColdkey ? HOTKEYS : [
  encodeAddress(createHash('sha256').update('preview-hotkey:' + coldkey).digest(), 42),
]).map((hotkey,i) => ({hotkey,uid:41+i*76}));
const challenges = new Map<string, { coldkey: string; expires: number }>();
const sessions = new Map<string, string>();
const changed = new Map<string, { status: string; terms: boolean; agreement: boolean; enabled: Set<string> }>();
function operator(coldkey: string) {
  if (!changed.has(coldkey)) changed.set(coldkey, {
    status: coldkey === existingColdkey ? 'verified' : 'unverified', terms: false, agreement: false,
    enabled: new Set(coldkey === existingColdkey ? [HOTKEYS[0]] : []),
  });
  return changed.get(coldkey)!;
}

let signedIn = false;
Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT ?? 8193), async fetch(r) {
  const url = new URL(r.url), p = url.pathname, m = r.method;
  const file = p === '/' ? 'index.html' : p === '/admin' ? 'admin.html' : /^\/[\w.-]+\.(js|css|woff2|svg)$/.test(p) ? p.slice(1) : null;
  if (m === 'GET' && file) return new Response(Bun.file(join(publicDir, file)), { headers: { 'content-type': TYPES[file.split('.').pop()!], 'cache-control': 'no-cache',
    'content-security-policy': "default-src 'self'; img-src 'self' blob: data:; frame-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" } });
  const token = /(?:^|; )preview_operator=([a-f0-9]+)/.exec(r.headers.get('cookie') || '')?.[1] || '';
  const coldkey = sessions.get(token);
  if (p.startsWith('/api/operator') && m !== 'GET' && (r.headers.get('origin') !== url.origin || r.headers.get('x-kitani-operator') !== '1'))
    return json({error: 'Use the preview portal.'}, 403);
  if (p === '/api/operator/challenge' && m === 'POST') {
    const b = await r.json() as {coldkey: string};
    const message = 'Kitani local preview sign-in: ' + randomBytes(24).toString('hex');
    challenges.set(message, {coldkey: b.coldkey, expires: Date.now() + 300_000});
    return json({message});
  }
  if (p === '/api/operator/session' && m === 'POST') {
    const b = await r.json() as {coldkey: string; message: string; signature: string};
    const issued = challenges.get(b.message);
    if (!issued || issued.coldkey !== b.coldkey || issued.expires < Date.now() || !await verifyHotkeySignature(b.coldkey,b.message,b.signature))
      return json({error: 'Invalid or expired wallet proof.'}, 403);
    challenges.delete(b.message);
    const id = randomBytes(32).toString('hex'); sessions.set(id, b.coldkey);
    return Response.json({coldkey: b.coldkey}, {headers: {'set-cookie': 'preview_operator=' + id + '; HttpOnly; Path=/api; SameSite=Strict'}});
  }
  if (p === '/api/operator/session' && m === 'DELETE') {
    sessions.delete(token);
    return Response.json({ok:true}, {headers: {'set-cookie': 'preview_operator=; HttpOnly; Max-Age=0; Path=/api; SameSite=Strict'}});
  }
  if (p.startsWith('/api/operator')) {
    if (!coldkey) return json({error:'Sign in with your coldkey.'},401);
    const state = operator(coldkey);
    if (p === '/api/operator' && m === 'GET') return json({coldkey, verification_status:state.status,
      live_sumsub_approved:false, zdr_agreement_signed:state.agreement, agreement_version:'coldkey-v1', agreement_accepted:state.terms, miners:previewMiners(coldkey).map(m =>
        ({...m,enabled:state.enabled.has(m.hotkey),blocked:false}))});
    if (p === '/api/operator/verification' && m === 'GET') return json({environment:null,status:'not_started',available:false});
    if (p === '/api/operator/verification' && m === 'POST') return json({error:'External verification is unavailable in the local preview.'},503);
    if (p === '/api/operator/agreement' && m === 'GET') return json({version:'coldkey-v1',text:terms});
    if (p === '/api/operator/agreement' && m === 'POST') { state.terms=true; return json({ok:true}); }
    const key = /^\/api\/operator\/hotkeys\/([^/]+)\/zdr$/.exec(p)?.[1];
    if (m === 'PUT' && key && previewMiners(coldkey).some(m => m.hotkey === key)) {
      const {enabled} = await r.json() as {enabled:boolean};
      if (state.status !== 'verified' || (enabled && !state.enabled.has(key))) return json({error:'Verification and agreement required.'},403);
      if (enabled) state.enabled.add(key); else state.enabled.delete(key);
      return json({hotkey:key,enabled});
    }
  }
  if (p === '/api/config') return json({ agreement_version: 'v3', email_login: true });
  if (p === '/api/account') return account(url.searchParams.get('hotkey') ?? '');
  if (p === '/api/wallet') return json({ miners: previewMiners(url.searchParams.get('address') || '') });
  if (p === '/api/challenge') return json({ message: `kitani-provider:${url.searchParams.get('hotkey')}:${Math.floor(Date.now() / 1000)}` });
  if (p === '/api/agreement/preview') {
    const fields = { ...(await r.json() as Record<string, string>), coldkey, date: new Date().toISOString().slice(0, 10) };
    return json({ version: 'v3', text: agreement.replace(/\{\{(\w+)\}\}/g, (_, k) => fields[k] || '–'), sha256: 'b'.repeat(64) });
  }
  if (m === 'POST' && p === '/api/applications' && coldkey) {
    operator(coldkey).agreement = true;
    return json({id:'a1',agreement_sha256:'b'.repeat(64)});
  }
  if (p === '/api/admin/login') return json({ ok: true });
  if (p === '/api/admin/session') { signedIn = true; return json({ ok: true }); }
  if (p === '/api/admin/logout') { signedIn = false; return json({ ok: true }); }
  if (p.startsWith('/api/admin/')) {
    if (!signedIn) return json({ error: 'sign in' }, 401);
    const revoked = /^\/api\/admin\/coldkeys\/([^/]+)\/(?:ban|revoke)$/.exec(p);
    if (revoked && m === 'POST') {
      const state = changed.get(revoked[1]);
      if (!state || state.status !== 'verified') return json({error:'No verified coldkey.'}, 404);
      const disabled = state.enabled.size;
      state.enabled.clear(); state.status='revoked';
      return json({ok:true,disabled});
    }
    if (p === '/api/admin/me') return json({ email: 'admin@example.com' });
    if (p === '/api/admin/applications') { const s = url.searchParams.get('status'); return json({ applications: applications.filter(a => !s || a.status === s) }); }
    if (p === '/api/admin/audit') return json({ audit: [
      { at: ago(5), actor: 'admin@example.com', action: 'document.view', detail: 'a1 id_front', ip: '203.0.113.9' },
      { at: ago(3000), actor: 'admin@example.com', action: 'application.approve', detail: 'a2', ip: '203.0.113.9' } ] });
    const doc = p.match(/^\/api\/admin\/documents\/(\w+)$/);
    if (doc) return new Response(placeholder(doc[1].replace('_', ' ')), { headers: { 'content-type': 'image/svg+xml' } });
    const one = p.match(/^\/api\/admin\/applications\/(\w+)(\/decision|\/purge)?$/);
    const a = one && applications.find(x => x.id === one[1]);
    if (a && one![2] === '/decision') {
      const { decision } = await r.json() as { decision: string };
      if (decision === 'approve') return json({error:'Manual approvals have closed.'},410);
      a.status='rejected'; a.zdr_enabled=false;
      return json({ ok: true });
    }
    if (a && one![2]) return json({ ok: true });
    if (a) return json({ application: detail(a), documents: a.id_submitted_at ? ['id_front', 'selfie'].map(kind => ({ id: kind, kind, bytes: 184_320, mime: 'image/svg+xml', purged_at: null })) : [] });
  }
  return json({ error: 'not found' }, 404);
} });
console.log('provider UI preview on http://localhost:' + (process.env.PORT ?? 8193));
