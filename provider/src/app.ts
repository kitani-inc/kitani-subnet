import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import type { SQL } from 'bun';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Mailer } from './crypto';
import { Challenges, LoginLinks, Sessions, Vault, safeEqual, sha256hex, validHotkey, verifyHotkeySignature } from './crypto';

export const AGREEMENT_VERSION = 'v2';
const MAX_DOC_BYTES = 10 * 1024 * 1024;
export const DOC_RETENTION_DAYS = 30;
/** An application with ID submitted but never reviewed is withdrawn (and its documents purged) after this. */
export const PENDING_RETENTION_DAYS = 60;
/** Identity documents waiting for review, in total: past this, uploads wait until reviews catch up. */
export const MAX_QUEUED_DOC_BYTES = 2 * 1024 ** 3;
export const ADMIN_PAGE = 100;

export interface Deps {
  sql: SQL;
  agreement: string;                       // template with {{placeholders}}
  challenges: Challenges;
  vault: Vault;
  sessions: Sessions;
  links: LoginLinks;
  mail: Mailer | null;                     // Resend; null disables admin sign-in and applicant emails
  adminEmails: string[];                   // lower-case
  baseUrl: string;                         // https://provider.kitani.ai
  gateway: (path: string) => Promise<any>; // public gateway JSON (leaderboard)
  walletMiners?: (address: string) => Promise<{hotkey:string; uid:number}[]>;
  registered: (hotkey: string) => Promise<boolean | null>;
  maxQueuedDocBytes?: number;
  now?: () => Date;
  publicDir: string;
}

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
const bad = (m: string) => new HttpError(400, m);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

const FIELDS = {
  legal_name: [1, 200], entity: [1, 200], registration_number: [0, 100], address: [1, 400], email: [3, 254],
  hosting_provider: [1, 200], models: [1, 400], signer_name: [1, 200], signer_title: [1, 200],
} as const;
type Details = Record<keyof typeof FIELDS, string>;

function details(body: any): Details {
  const out: any = {};
  for (const [k, [min, max]] of Object.entries(FIELDS)) {
    const v = typeof body?.[k] === 'string' ? body[k].replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
    if (v.length < min || v.length > max) throw bad(`${k.replace(/_/g, ' ')} is required (at most ${max} characters)`);
    out[k] = v;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) throw bad('email is not valid');
  return out;
}

const longDate = (d: Date) => d.toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });

export function renderAgreement(template: string, d: Details & { hotkey: string }, date: Date) {
  const values: Record<string, string> = { ...d, registration_number: d.registration_number || 'none', date: longDate(date) };
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => {
    if (!(k in values)) throw new Error('agreement placeholder ' + k);
    return values[k].replace(/[*_`#|<>\[\]]/g, '');   // no markdown injection into the signed text
  });
}

const sniff = (b: Uint8Array) =>
  b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? 'image/jpeg'
  : b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 ? 'image/png'
  : b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 ? 'application/pdf' : null;

/** Small per-IP limiter for writes. */
export class Limiter {
  private hits = new Map<string, number[]>();
  constructor(private max: number, private windowMs: number, private now = Date.now) {}
  take(ip: string) {
    const t = this.now(), list = (this.hits.get(ip) ?? []).filter(x => x > t - this.windowMs);
    if (list.length >= this.max) return false;
    if (!this.hits.has(ip) && this.hits.size >= 10_000) {
      // Expire idle addresses without discarding active limits. At capacity, reject new
      // addresses rather than allowing address churn to reset everybody's history.
      for (const [k, v] of this.hits) if (v[v.length - 1] <= t - this.windowMs) this.hits.delete(k);
      if (this.hits.size >= 10_000) return false;
    }
    list.push(t); this.hits.set(ip, list);
    return true;
  }
}

export function createApp(deps: Deps) {
  const now = deps.now ?? (() => new Date());
  const writes = new Limiter(30, 3600_000), admin = new Limiter(20, 600_000);
  // Behind our own Caddy: the last X-Forwarded-For hop is the one it added (earlier ones are client-supplied).
  const ip = (r: Request) => (r.headers.get('x-forwarded-for') ?? '').split(',').map(h => h.trim()).filter(Boolean).at(-1) || 'unknown';

  const audit = (actor: string, action: string, appId: string | null, detail: string, r: Request) =>
    deps.sql`INSERT INTO provider_audit(actor,action,application_id,detail,ip) VALUES(${actor},${action},${appId},${detail},${ip(r)})`;

  function adminOf(r: Request) {
    const cookie = (r.headers.get('cookie') ?? '').split(';').map(s => s.trim()).find(s => s.startsWith('kp_admin='));
    const email = deps.sessions.read(cookie?.slice('kp_admin='.length));
    if (!email || !deps.adminEmails.includes(email)) throw new HttpError(401, 'sign in required');
    // CSRF: the cookie is SameSite=Strict, and writes must also carry this header (not settable cross-site without CORS).
    if (r.method !== 'GET' && r.headers.get('x-kitani-admin') !== '1') throw new HttpError(403, 'missing header');
    return email;
  }

  async function account(hotkey: string) {
    if (!validHotkey(hotkey)) throw bad('not a valid SS58 hotkey');
    const [board, registered, checks, zdr, apps] = await Promise.all([
      deps.gateway('/v1/subnet/leaderboard').catch(() => null),
      deps.registered(hotkey).catch(() => null),
      deps.sql`SELECT kind, model, ok, detail, created_at FROM subnet_checks
        WHERE hotkey=${hotkey} AND created_at > now() - interval '24 hours' AND kind <> 'liveness'
        ORDER BY created_at DESC LIMIT 50`,
      deps.sql`SELECT enabled FROM subnet_zdr_providers WHERE hotkey=${hotkey}`,
      deps.sql`SELECT status, created_at, id_submitted_at, reviewed_at, review_note FROM provider_applications
        WHERE hotkey=${hotkey} ORDER BY created_at DESC LIMIT 1`,
    ]);
    const liveness = await deps.sql`SELECT COUNT(*) FILTER (WHERE ok)::int AS ok, COUNT(*)::int AS n FROM subnet_checks
      WHERE hotkey=${hotkey} AND kind='liveness' AND created_at > now() - interval '24 hours'`;
    const m = board?.miners?.find((x: any) => x.hotkey === hotkey) ?? null;
    const app = apps[0] ?? null;
    return {
      hotkey, registered,
      epoch: board?.epoch ?? null,
      miner: m && { online: m.online, version: m.miner_version, draining: m.draining, active_requests: Object.values(m.slots ?? {}).reduce<number>((sum, slot: any) => sum + Number(slot.active ?? 0), 0), tier: m.tier, models: m.models, online_since: m.online_since, epoch_requests: m.epoch_requests,
        last_weight: m.last_weight, last_uptime: m.last_uptime, last_gated: m.last_gated },
      liveness_24h: { ok: Number(liveness[0]?.ok ?? 0), total: Number(liveness[0]?.n ?? 0) },
      // Pass/fail and a reason only: never scores, which would help tune a cheaper model to the limits.
      checks: checks.map((c: any) => {
        const admission = typeof c.detail === 'string' && c.detail.startsWith('admission:');
        const reason = (admission ? c.detail.slice(10).replace(/^legacy:/, '') : c.detail) ?? null;
        return { kind: admission ? 'admission' : c.kind === 'verify' ? 'recheck' : c.kind, model: c.model, ok: c.ok,
          reason: c.ok ? null : reason, at: c.created_at,
          gates_epoch: !c.ok && !admission };
      }),
      zdr: { approved: zdr[0]?.enabled === true,
        application: app && { status: app.status, submitted: app.created_at, id_submitted: app.id_submitted_at, reviewed: app.reviewed_at,
          note: app.status === 'rejected' ? app.review_note : '' } },
    };
  }

  async function apply(r: Request, body: any) {
    const hotkey = String(body?.hotkey ?? '');
    if (!validHotkey(hotkey)) throw bad('not a valid SS58 hotkey');
    if (!deps.challenges.check(hotkey, body?.message)) throw bad('the message to sign has expired or is wrong; get a new one');
    if (!(await verifyHotkeySignature(hotkey, body.message, String(body?.signature ?? '')))) throw bad('signature does not match this hotkey');
    // Only miners on the subnet apply: a fresh key costs nothing, a registration costs TAO.
    const registered = await deps.registered(hotkey).catch(() => null);
    if (registered === null) throw new HttpError(503, 'the miner registry is unavailable; try again shortly');
    if (!registered) throw bad('this hotkey is not registered on the subnet; register it, then apply');
    if (body?.accept !== true) throw bad('you must accept the agreement');
    if (body?.agreement_version !== AGREEMENT_VERSION) throw bad('the agreement changed; reload the page');
    const d = details(body);
    const open = await deps.sql`SELECT status FROM provider_applications WHERE hotkey=${hotkey} AND status IN ('awaiting_id','pending_review','approved')`;
    if (open.some((a: any) => a.status !== 'awaiting_id')) throw new HttpError(409, 'this hotkey already has an application under review or approved');
    if (open.length) await deps.sql`UPDATE provider_applications SET status='withdrawn', upload_token_sha256=NULL WHERE hotkey=${hotkey} AND status='awaiting_id'`;
    const signedAt = now(), text = renderAgreement(deps.agreement, { ...d, hotkey }, signedAt), hash = sha256hex(text);
    if (body?.agreement_sha256 && body.agreement_sha256 !== hash) throw bad('the agreement you saw differs from the one being signed; review it again');
    const id = randomUUID(), token = randomBytes(32).toString('base64url');
    await deps.sql`INSERT INTO provider_applications(id,hotkey,status,legal_name,entity,registration_number,address,email,hosting_provider,models,
        signer_name,signer_title,agreement_version,agreement_text,agreement_sha256,signed_at,signed_ip,signed_user_agent,hotkey_message,hotkey_signature,upload_token_sha256)
      VALUES(${id},${hotkey},'awaiting_id',${d.legal_name},${d.entity},${d.registration_number},${d.address},${d.email},${d.hosting_provider},${d.models},
        ${d.signer_name},${d.signer_title},${AGREEMENT_VERSION},${text},${hash},${signedAt},${ip(r)},${(r.headers.get('user-agent') ?? '').slice(0, 300)},
        ${body.message},${String(body.signature).replace(/^0x/, '')},${sha256hex(token)})`;
    return { id, upload_token: token, agreement_sha256: hash, signed_at: signedAt.toISOString() };
  }

  async function upload(r: Request, id: string) {
    const form = await r.formData().catch(() => { throw bad('expected a multipart form'); });
    const token = String(form.get('token') ?? '');
    const [app] = await deps.sql`SELECT id, status, upload_token_sha256 FROM provider_applications WHERE id=${id}`;
    if (!app || app.status !== 'awaiting_id' || !app.upload_token_sha256 || !safeEqual(app.upload_token_sha256, sha256hex(token)))
      throw new HttpError(403, 'this upload link is not valid');
    const type = String(form.get('document_type') ?? '');
    if (!['passport', 'drivers_license', 'national_id'].includes(type)) throw bad('choose the document type');
    const files: { kind: string; data: Uint8Array; mime: string }[] = [];
    for (const kind of ['id_front', 'id_back', 'selfie']) {
      const f = form.get(kind);
      if (!(f instanceof Blob) || f.size === 0) {
        if (kind === 'id_back') continue;
        throw bad(kind === 'selfie' ? 'a photo of you holding the document is required' : 'a photo of the document is required');
      }
      if (f.size > MAX_DOC_BYTES) throw bad(`${kind} is larger than 10 MB`);
      const data = new Uint8Array(await f.arrayBuffer()), mime = sniff(data);
      if (!mime || (kind === 'selfie' && mime === 'application/pdf')) throw bad(`${kind} must be a JPEG or PNG${kind === 'selfie' ? '' : ' (or PDF)'}`);
      files.push({ kind, data, mime });
    }
    const incoming = files.reduce((n, f) => n + f.data.length, 0), quota = deps.maxQueuedDocBytes ?? MAX_QUEUED_DOC_BYTES;
    await deps.sql.begin(async tx => {
      // One upload at a time checks the queue, so parallel uploads cannot all fit under the quota.
      await tx`SELECT pg_advisory_xact_lock(hashtext('provider_documents_queue'))`;
      const [q] = await tx`SELECT COALESCE(SUM(d.bytes),0)::bigint AS bytes FROM provider_documents d
        JOIN provider_applications a ON a.id=d.application_id WHERE a.status='pending_review' AND d.ciphertext IS NOT NULL`;
      if (Number(q.bytes) + incoming > quota) throw new HttpError(503, 'the review queue is full; try again in a day or two');
      const [still] = await tx`SELECT status FROM provider_applications WHERE id=${id} FOR UPDATE`;
      if (still?.status !== 'awaiting_id') throw new HttpError(403, 'this upload link is not valid');
      for (const f of files) {
        const docId = randomUUID(), sealed = deps.vault.seal(f.data, `${id}|${f.kind}`);
        await tx`INSERT INTO provider_documents(id,application_id,kind,mime,bytes,sha256,iv,ciphertext)
          VALUES(${docId},${id},${f.kind},${f.mime},${f.data.length},${sha256hex(f.data)},${sealed.iv},${sealed.ciphertext})`;
      }
      await tx`UPDATE provider_applications SET status='pending_review', id_document_type=${type}, id_submitted_at=now(), upload_token_sha256=NULL WHERE id=${id}`;
    });
    return { status: 'pending_review' };
  }

  async function decide(r: Request, email: string, id: string, body: any) {
    const decision = body?.decision, note = typeof body?.note === 'string' ? body.note.slice(0, 2000) : '';
    if (!['approve', 'reject', 'revoke'].includes(decision)) throw bad('decision must be approve, reject or revoke');
    const [app] = await deps.sql`SELECT hotkey, status, legal_name FROM provider_applications WHERE id=${id}`;
    if (!app) throw new HttpError(404, 'no such application');
    await deps.sql.begin(async tx => {
      if (decision === 'approve') {
        if (app.status !== 'pending_review') throw bad('only applications with ID submitted can be approved');
        await tx`INSERT INTO subnet_zdr_providers(hotkey,label,enabled) VALUES(${app.hotkey},${String(app.legal_name).slice(0, 100)},true)
          ON CONFLICT(hotkey) DO UPDATE SET enabled=true, label=EXCLUDED.label, updated_at=now()`;
        await tx`UPDATE provider_applications SET status='approved', reviewed_at=now(), reviewed_by=${email}, review_note=${note} WHERE id=${id}`;
      } else if (decision === 'reject') {
        if (!['pending_review', 'awaiting_id'].includes(app.status)) throw bad('only open applications can be rejected');
        await tx`UPDATE provider_applications SET status='rejected', reviewed_at=now(), reviewed_by=${email}, review_note=${note}, upload_token_sha256=NULL WHERE id=${id}`;
      } else {
        if (app.status !== 'approved') throw bad('only approved applications can be revoked');
        await tx`UPDATE subnet_zdr_providers SET enabled=false, updated_at=now() WHERE hotkey=${app.hotkey}`;
        await tx`UPDATE provider_applications SET status='rejected', reviewed_at=now(), reviewed_by=${email}, review_note=${note || 'approval revoked'} WHERE id=${id}`;
      }
    });
    await audit(email, decision, id, note, r);
    if (deps.mail) {
      const [a] = await deps.sql`SELECT email, hotkey FROM provider_applications WHERE id=${id}`;
      const text = decision === 'approve'
        ? `Your ZDR provider application for hotkey ${a.hotkey} is approved. ZDR traffic is routed to it from its next connection; no restart is needed.\n\nStatus: ${deps.baseUrl}/#account?hotkey=${a.hotkey}`
        : decision === 'reject'
        ? `Your ZDR provider application for hotkey ${a.hotkey} was not approved.${note ? `\n\nReviewer's note: ${note}` : ''}\n\nQuestions: zdrp@kitani.ai`
        : `ZDR approval for hotkey ${a.hotkey} has been revoked.${note ? `\n\nReason: ${note}` : ''}\n\nQuestions: zdrp@kitani.ai`;
      await deps.mail(a.email, decision === 'approve' ? 'Your Kitani ZDR application is approved' : 'Your Kitani ZDR application', text)
        .catch(e => console.error('decision email', e));
    }
    return { ok: true };
  }

  /** Delete document ciphertext 30 days after a decision; withdraw applications left unreviewed for 60 days. */
  async function purgeExpired() {
    await deps.sql`UPDATE provider_applications SET status='withdrawn', upload_token_sha256=NULL,
        review_note='withdrawn: not reviewed within ' || ${PENDING_RETENTION_DAYS}::text || ' days'
      WHERE status='pending_review' AND id_submitted_at < now() - make_interval(days => ${PENDING_RETENTION_DAYS})`;
    const rows = await deps.sql`UPDATE provider_documents d SET ciphertext=NULL, iv=NULL, purged_at=now()
      FROM provider_applications a WHERE d.application_id=a.id AND d.ciphertext IS NOT NULL
        AND ((a.status IN ('approved','rejected') AND a.reviewed_at < now() - make_interval(days => ${DOC_RETENTION_DAYS}))
          OR (a.status = 'withdrawn' AND a.created_at < now() - make_interval(days => ${DOC_RETENTION_DAYS})))
      RETURNING d.id`;
    return rows.length;
  }

  const headers = {
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
    'strict-transport-security': 'max-age=31536000',
  };
  const page = (file: string, csp: string) => new Response(Bun.file(`${deps.publicDir}/${file}`), {
    headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'content-security-policy': csp } });
  const siteCsp = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
  const adminCsp = "default-src 'self'; img-src 'self' blob: data:; frame-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

  async function handle(r: Request): Promise<Response> {
    const url = new URL(r.url), p = url.pathname, m = r.method;
    if (m === 'GET' && (p === '/' || p === '/index.html')) return page('index.html', siteCsp);
    if (m === 'GET' && p === '/favicon.svg') return new Response(Bun.file(deps.publicDir + p), { headers: { ...headers, 'content-type': 'image/svg+xml' } });
    if (m === 'GET' && p === '/admin') return page('admin.html', adminCsp);
    if (m === 'GET' && (p === '/portal-ui.js' || p === '/kitani-sans.woff2' || p === '/inter-variable.woff2')) return new Response(Bun.file(deps.publicDir + p), { headers: { ...headers, 'content-type': p.endsWith('.js') ? 'text/javascript' : 'font/woff2' } });
    if (m === 'GET' && p === '/portal.css') return new Response(Bun.file(deps.publicDir + '/portal.css'), { headers: { ...headers, 'content-type': 'text/css' } });
    if (m === 'GET' && p === '/api/wallet') {
      const raw = url.searchParams.get('address') ?? '';
      let address: string;
      try {
        if (raw.length > 100) throw Error();
        const key = decodeAddress(raw);
        if (key.length !== 32) throw Error();
        address = encodeAddress(key, 42);
      } catch { throw bad('Choose a Substrate account with a 32-byte public key.'); }
      try {
        if (!deps.walletMiners) throw Error();
        return json({ miners: await deps.walletMiners(address) });
      } catch { throw new HttpError(503, 'Miner registry unavailable. Retry or look up your hotkey below.'); }
    }
    if (m === 'GET' && p === '/health') return new Response('ok');
    if (m === 'GET' && p === '/api/config') return json({ agreement_version: AGREEMENT_VERSION, email_login: !!deps.mail });
    if (m === 'GET' && p === '/api/account') return json(await account(url.searchParams.get('hotkey') ?? ''));
    if (m === 'GET' && p === '/api/challenge') {
      const hotkey = url.searchParams.get('hotkey') ?? '';
      if (!validHotkey(hotkey)) throw bad('not a valid SS58 hotkey');
      return json({ message: deps.challenges.issue(hotkey) });
    }
    if (m === 'POST' && p === '/api/agreement/preview') {
      const body = await r.json().catch(() => null);
      const hotkey = String(body?.hotkey ?? '');
      if (!validHotkey(hotkey)) throw bad('not a valid SS58 hotkey');
      const text = renderAgreement(deps.agreement, { ...details(body), hotkey }, now());
      return json({ version: AGREEMENT_VERSION, text, sha256: sha256hex(text) });
    }
    if (m === 'POST' && p === '/api/applications') {
      if (!writes.take(ip(r))) throw new HttpError(429, 'too many attempts; try again later');
      return json(await apply(r, await r.json().catch(() => null)), 201);
    }
    const up = p.match(/^\/api\/applications\/([0-9a-f-]{36})\/documents$/);
    if (m === 'POST' && up) {
      if (!writes.take(ip(r))) throw new HttpError(429, 'too many attempts; try again later');
      return json(await upload(r, up[1]));
    }

    // Admin
    if (m === 'POST' && p === '/api/admin/login') {
      if (!admin.take(ip(r))) throw new HttpError(429, 'too many attempts; try again later');
      if (!deps.mail) throw new HttpError(503, 'email sign-in is not configured');
      const body = await r.json().catch(() => null);
      const email = String(body?.email ?? '').trim().toLowerCase();
      // Same answer whether or not the address is allowed, so this can't be used to find the admin address.
      if (deps.adminEmails.includes(email)) {
        const link = `${deps.baseUrl}/admin#login=${deps.links.issue(email)}`;
        await deps.mail(email, 'Sign in to Kitani provider review',
          `Sign in to the Kitani provider review page:\n\n${link}\n\nThe link works once and expires in 15 minutes. Requested from IP ${ip(r)}. If this wasn't you, ignore this email.`)
          .then(() => audit(email, 'login_link_sent', null, '', r))
          .catch(e => { console.error('login email', e); return audit(email, 'login_email_failed', null, String(e).slice(0, 300), r); });
      } else await audit(email.slice(0, 254) || 'unknown', 'login_denied', null, '', r);
      return json({ ok: true });
    }
    if (m === 'POST' && p === '/api/admin/session') {
      if (!admin.take(ip(r))) throw new HttpError(429, 'too many attempts; try again later');
      const body = await r.json().catch(() => null);
      const email = deps.links.consume(String(body?.token ?? ''));
      if (!email || !deps.adminEmails.includes(email)) throw new HttpError(403, 'this sign-in link is invalid or has expired');
      await audit(email, 'login', null, '', r);
      return json({ email }, 200, {
        'set-cookie': `kp_admin=${deps.sessions.issue(email)}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=28800` });
    }
    if (p === '/api/admin/logout' && m === 'POST')
      return json({ ok: true }, 200, { 'set-cookie': 'kp_admin=; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });
    if (p.startsWith('/api/admin/')) {
      const email = adminOf(r);
      if (m === 'GET' && p === '/api/admin/me') return json({ email });
      if (m === 'GET' && p === '/api/admin/applications') {
        const status = url.searchParams.get('status');
        const offset = Math.min(Math.max(Math.floor(Number(url.searchParams.get('offset') ?? 0)) || 0, 0), 1_000_000);
        const rows = await deps.sql`SELECT a.id, a.hotkey, a.status, a.legal_name, a.email, a.hosting_provider, a.models, a.created_at, a.id_submitted_at,
            a.reviewed_at, z.enabled AS zdr_enabled
          FROM provider_applications a LEFT JOIN subnet_zdr_providers z ON z.hotkey=a.hotkey
          WHERE ${status ? deps.sql`a.status=${status}` : deps.sql`a.status <> 'withdrawn'`}
          ORDER BY CASE a.status WHEN 'pending_review' THEN 0 WHEN 'awaiting_id' THEN 1 ELSE 2 END, a.created_at DESC, a.id
          LIMIT ${ADMIN_PAGE + 1} OFFSET ${offset}`;
        const more = rows.length > ADMIN_PAGE;
        return json({ applications: more ? rows.slice(0, ADMIN_PAGE) : rows, next_offset: more ? offset + ADMIN_PAGE : null });
      }
      const one = p.match(/^\/api\/admin\/applications\/([0-9a-f-]{36})(\/decision)?$/);
      if (one && m === 'GET' && !one[2]) {
        const [app] = await deps.sql`SELECT id, hotkey, status, legal_name, entity, registration_number, address, email, hosting_provider, models,
            signer_name, signer_title, agreement_version, agreement_text, agreement_sha256, signed_at, signed_ip, signed_user_agent,
            hotkey_message, hotkey_signature, id_document_type, id_submitted_at, reviewed_at, reviewed_by, review_note, created_at
          FROM provider_applications WHERE id=${one[1]}`;
        if (!app) throw new HttpError(404, 'no such application');
        const docs = await deps.sql`SELECT id, kind, mime, bytes, sha256, created_at, purged_at FROM provider_documents WHERE application_id=${one[1]} ORDER BY kind`;
        await audit(email, 'view_application', one[1], '', r);
        return json({ application: app, documents: docs });
      }
      if (one && m === 'POST' && one[2]) return json(await decide(r, email, one[1], await r.json().catch(() => null)));
      const doc = p.match(/^\/api\/admin\/documents\/([0-9a-f-]{36})$/);
      if (doc && m === 'GET') {
        const [d] = await deps.sql`SELECT application_id, kind, mime, iv, ciphertext, sha256 FROM provider_documents WHERE id=${doc[1]}`;
        if (!d || !d.ciphertext) throw new HttpError(404, 'document not found or already deleted');
        const plain = deps.vault.open(d.iv, d.ciphertext, `${d.application_id}|${d.kind}`);
        if (sha256hex(plain) !== d.sha256) throw new HttpError(500, 'document integrity check failed');
        await audit(email, 'view_document', d.application_id, d.kind, r);
        return new Response(plain, { headers: { ...headers, 'content-type': d.mime, 'cache-control': 'no-store, private',
          'content-disposition': 'inline', 'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" } });
      }
      const purge = p.match(/^\/api\/admin\/applications\/([0-9a-f-]{36})\/purge$/);
      if (purge && m === 'POST') {
        const rows = await deps.sql`UPDATE provider_documents SET ciphertext=NULL, iv=NULL, purged_at=now() WHERE application_id=${purge[1]} AND ciphertext IS NOT NULL RETURNING id`;
        await audit(email, 'purge_documents', purge[1], String(rows.length), r);
        return json({ purged: rows.length });
      }
      if (m === 'GET' && p === '/api/admin/audit') {
        return json({ audit: await deps.sql`SELECT actor, action, application_id, detail, ip, at FROM provider_audit ORDER BY at DESC LIMIT 200` });
      }
    }
    return json({ error: 'not found' }, 404);
  }

  return {
    purgeExpired,
    async fetch(r: Request) {
      try { return await handle(r); }
      catch (e) {
        if (e instanceof HttpError) return json({ error: e.message }, e.status);
        console.error('provider error', e);
        return json({ error: 'internal error' }, 500);
      }
    },
  };
}
