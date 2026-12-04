// Local UI preview: serves public/ with canned API responses. No database, gateway or mail.
// Run `bun run preview`, then open http://localhost:8193 (admin: http://localhost:8193/admin#login=preview).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const publicDir = join(import.meta.dir, '../public');
const agreement = readFileSync(join(import.meta.dir, '../agreement/v2.md'), 'utf8');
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
const detail = (a: (typeof applications)[number]) => ({ ...a, entity: 'a limited company under the laws of Germany', registration_number: 'HRB 123456',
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

let signedIn = false;
Bun.serve({ port: Number(process.env.PORT ?? 8193), async fetch(r) {
  const url = new URL(r.url), p = url.pathname, m = r.method;
  const file = p === '/' ? 'index.html' : p === '/admin' ? 'admin.html' : /^\/[\w.-]+\.(js|css|woff2|svg)$/.test(p) ? p.slice(1) : null;
  if (m === 'GET' && file) return new Response(Bun.file(join(publicDir, file)), { headers: { 'content-type': TYPES[file.split('.').pop()!], 'cache-control': 'no-cache',
    'content-security-policy': "default-src 'self'; img-src 'self' blob: data:; frame-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" } });
  if (p === '/api/config') return json({ agreement_version: 'v2', email_login: true });
  if (p === '/api/account') return account(url.searchParams.get('hotkey') ?? '');
  if (p === '/api/wallet') return json({ miners: HOTKEYS.map((hotkey, i) => ({ hotkey, uid: 41 + i * 76 })) });
  if (p === '/api/challenge') return json({ message: `kitani-provider:${url.searchParams.get('hotkey')}:${Math.floor(Date.now() / 1000)}` });
  if (p === '/api/agreement/preview') {
    const fields = { ...(await r.json() as Record<string, string>), date: new Date().toISOString().slice(0, 10) };
    return json({ text: agreement.replace(/\{\{(\w+)\}\}/g, (_, k) => fields[k] || '–'), sha256: 'b'.repeat(64) });
  }
  if (m === 'POST' && p === '/api/applications') return json({ id: 'a1', upload_token: 'preview' });
  if (m === 'POST' && /^\/api\/applications\/\w+\/documents$/.test(p)) return json({ ok: true });
  if (p === '/api/admin/login') return json({ ok: true });
  if (p === '/api/admin/session') { signedIn = true; return json({ ok: true }); }
  if (p === '/api/admin/logout') { signedIn = false; return json({ ok: true }); }
  if (p.startsWith('/api/admin/')) {
    if (!signedIn) return json({ error: 'sign in' }, 401);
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
      a.status = decision === 'approve' ? 'approved' : 'rejected'; a.zdr_enabled = decision === 'approve';
      return json({ ok: true });
    }
    if (a && one![2]) return json({ ok: true });
    if (a) return json({ application: detail(a), documents: a.id_submitted_at ? ['id_front', 'selfie'].map(kind => ({ id: kind, kind, bytes: 184_320, mime: 'image/svg+xml', purged_at: null })) : [] });
  }
  return json({ error: 'not found' }, 404);
} });
console.log('provider UI preview on http://localhost:' + (process.env.PORT ?? 8193));
