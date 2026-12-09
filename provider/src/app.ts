import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import type { SQL } from 'bun';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Mailer } from './crypto';
import { LoginLinks, Sessions, Vault, safeEqual, sha256hex, validHotkey } from './crypto';

import { createOperator, HttpError, managementVersion } from './operator';

export const AGREEMENT_VERSION = 'v3';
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
  managementAgreement?: string;
  ownerOf?: (hotkey: string) => Promise<string | null>; // null means unregistered; throw on stale or unavailable data
  ownedMiners?: (coldkey: string) => Promise<{hotkey:string; uid:number}[]>;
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

export function renderAgreement(template: string, d: Details & { hotkey: string; coldkey?: string }, date: Date) {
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
  const operator = createOperator(deps);
  const operatorLogin = new Limiter(60, 600_000), challengeBudget = new Limiter(120,60_000), operatorWrites = new Limiter(120, 600_000);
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
    const [board, registered, checks, zdr] = await Promise.all([
      deps.gateway('/v1/subnet/leaderboard').catch(() => null),
      deps.registered(hotkey).catch(() => null),
      deps.sql`SELECT kind, model, ok, detail, created_at FROM subnet_checks
        WHERE hotkey=${hotkey} AND created_at > now() - interval '24 hours' AND kind <> 'liveness'
        ORDER BY created_at DESC LIMIT 50`,
      deps.sql`SELECT z.enabled,z.coldkey,z.operator_blocked,k.status FROM subnet_zdr_providers z
        LEFT JOIN subnet_zdr_coldkeys k ON k.coldkey=z.coldkey WHERE z.hotkey=${hotkey}`,
    ]);
    const liveness = await deps.sql`SELECT COUNT(*) FILTER (WHERE ok)::int AS ok, COUNT(*)::int AS n FROM subnet_checks
      WHERE hotkey=${hotkey} AND kind='liveness' AND created_at > now() - interval '24 hours'`;
    const m = board?.miners?.find((x: any) => x.hotkey === hotkey) ?? null;
    const owner = zdr[0]?.enabled ? await operator.ownerOf(hotkey).catch(() => null) : null;
    const enabled = !!owner && zdr[0]?.coldkey === owner && zdr[0]?.status === 'verified' && !zdr[0]?.operator_blocked;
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
      zdr: { approved: enabled, enabled },
    };
  }

  async function apply(r: Request, body: any) {
    const hotkey = String(body?.hotkey ?? '');
    if (!validHotkey(hotkey)) throw bad('not a valid SS58 hotkey');
    operator.checkWrite(r);
    const actor = await operator.session(r);
    await operator.requireOwner(actor.coldkey, hotkey);
    if (body?.accept !== true) throw bad('you must accept the agreement');
    if (body?.agreement_version !== AGREEMENT_VERSION) throw bad('the agreement changed; reload the page');
    const d = details(body);
    const signedAt = now(), text = renderAgreement(deps.agreement, { ...d, hotkey, coldkey: actor.coldkey }, signedAt), hash = sha256hex(text);
    if (body?.agreement_sha256 !== hash) throw bad('the agreement you saw differs from the one being signed; review it again');
    const id = randomUUID(), token = randomBytes(32).toString('base64url');
    await deps.sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${actor.coldkey},0))`;
      const [verified] = await tx`SELECT status FROM subnet_zdr_coldkeys WHERE coldkey=${actor.coldkey}`;
      if (verified) throw new HttpError(409, 'This coldkey already has a verification decision. Contact the reviewer if needed.');
      const [pending] = await tx`SELECT 1 FROM provider_applications WHERE status='pending_review'
        AND (coldkey=${actor.coldkey} OR (coldkey IS NULL AND hotkey=${hotkey})) LIMIT 1`;
      if (pending) throw new HttpError(409, 'There is already an application under review.');
      await tx`UPDATE provider_applications SET status='withdrawn',upload_token_sha256=NULL
        WHERE coldkey=${actor.coldkey} AND status='awaiting_id'`;
      await tx`INSERT INTO provider_applications(id,coldkey,hotkey,status,legal_name,entity,registration_number,address,email,hosting_provider,models,
          signer_name,signer_title,agreement_version,agreement_text,agreement_sha256,signed_at,signed_ip,signed_user_agent,coldkey_message,coldkey_signature,upload_token_sha256)
        VALUES(${id},${actor.coldkey},${hotkey},'awaiting_id',${d.legal_name},${d.entity},${d.registration_number},${d.address},${d.email},${d.hosting_provider},${d.models},
          ${d.signer_name},${d.signer_title},${AGREEMENT_VERSION},${text},${hash},${signedAt},${ip(r)},${(r.headers.get('user-agent') ?? '').slice(0,300)},
          ${actor.message},${actor.signature},${sha256hex(token)})`;
    });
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

  async function revokeColdkey(tx: SQL, coldkey: string) {
    const [row] = await tx`UPDATE subnet_zdr_coldkeys SET status='revoked',updated_at=now() WHERE coldkey=${coldkey} RETURNING coldkey`;
    if (!row) throw new HttpError(404,'No verification record for this coldkey.');
    const disabled = await tx`UPDATE subnet_zdr_providers SET enabled=false,updated_at=now() WHERE coldkey=${coldkey} AND enabled RETURNING hotkey`;
    return disabled.length;
  }

  async function decide(r: Request, email: string, id: string, body: any) {
    const decision = body?.decision, note = typeof body?.note === 'string' ? body.note.slice(0, 2000) : '';
    if (!['approve', 'reject', 'revoke'].includes(decision)) throw bad('decision must be approve, reject or revoke');
    const app = await deps.sql.begin(async tx => {
      const [app] = await tx`SELECT hotkey,coldkey,status,email,legal_name,agreement_version FROM provider_applications WHERE id=${id} FOR UPDATE`;
      if (!app) throw new HttpError(404, 'no such application');
      if (decision === 'approve') {
        if (app.status !== 'pending_review') throw bad('only applications with ID submitted can be approved');
        const coldkey = await operator.ownerOf(app.hotkey);
        if (!coldkey || (app.coldkey && app.coldkey !== coldkey))
          throw new HttpError(409,'The registered owner changed or the hotkey is no longer registered. Review it again with the correct wallet.');
        if (!app.coldkey && app.agreement_version === 'v2' && body?.confirmed_coldkey !== coldkey)
          throw new HttpError(409,'Verify the applicant controls the current coldkey before approving this legacy application.');
        const [verified] = await tx`INSERT INTO subnet_zdr_coldkeys(coldkey,status,verification_method,verification_source,source_application_id)
          VALUES(${coldkey},'verified','manual','portal_manual_review',${id})
          ON CONFLICT(coldkey) DO UPDATE SET updated_at=now() WHERE subnet_zdr_coldkeys.status='verified' RETURNING coldkey`;
        if (!verified) throw new HttpError(409,'This coldkey has a reviewer revocation. Resolve it before approval.');
        // A pending v2 agreement already requested routing for this one named hotkey.
        // v3 operators choose their enabled hotkeys after review.
        if (app.agreement_version === 'v2') {
          await tx`INSERT INTO subnet_zdr_providers(hotkey,coldkey,enabled) VALUES(${app.hotkey},${coldkey},true)
            ON CONFLICT(hotkey) DO UPDATE SET coldkey=EXCLUDED.coldkey,enabled=true,updated_at=now()
            WHERE NOT subnet_zdr_providers.operator_blocked AND (subnet_zdr_providers.coldkey IS NULL OR subnet_zdr_providers.coldkey=EXCLUDED.coldkey)`;
        }
        await tx`UPDATE provider_applications SET coldkey=${coldkey},status='approved',reviewed_at=now(),reviewed_by=${email},review_note=${note} WHERE id=${id}`;
      } else if (decision === 'reject') {
        if (!['pending_review','awaiting_id'].includes(app.status)) throw bad('only open applications can be rejected');
        await tx`UPDATE provider_applications SET status='rejected',reviewed_at=now(),reviewed_by=${email},review_note=${note},upload_token_sha256=NULL WHERE id=${id}`;
      } else {
        if (app.status !== 'approved') throw bad('only approved applications can be revoked');
        if (app.coldkey) {
          const [source] = await tx`SELECT source_application_id FROM subnet_zdr_coldkeys WHERE coldkey=${app.coldkey} FOR UPDATE`;
          if (!source || source.source_application_id !== id)
            throw new HttpError(409,'This application is not the source of the current verification. Review the coldkey directly to revoke it.');
          await revokeColdkey(tx, app.coldkey);
        } else {
          await tx`UPDATE subnet_zdr_providers SET enabled=false,operator_blocked=true,updated_at=now() WHERE hotkey=${app.hotkey} AND coldkey IS NULL`;
        }
        await tx`UPDATE provider_applications SET status='rejected',reviewed_at=now(),reviewed_by=${email},review_note=${note || 'approval revoked'} WHERE id=${id}`;
      }
      const subject = app.coldkey || (decision === 'approve' ? body?.confirmed_coldkey : null) || app.hotkey;
      await tx`INSERT INTO provider_audit(actor,action,application_id,detail,ip) VALUES(${email},${decision},${id},${subject + (note ? ' '+note : '')},${ip(r)})`;
      return app;
    });
    if (deps.mail) {
      const a = app;
      const text = decision === 'approve'
        ? `Your SN132 coldkey has been verified. Sign in with your coldkey to choose which registered hotkeys can receive ZDR traffic.\n\nStatus: ${deps.baseUrl}/#account?hotkey=${a.hotkey}`
        : decision === 'reject'
        ? `Your ZDR provider application for hotkey ${a.hotkey} was not approved.${note ? `\n\nReviewer's note: ${note}` : ''}\n\nQuestions: zdrp@kitani.ai`
        : `Your ZDR approval has been revoked.${note ? `\n\nReason: ${note}` : ''}\n\nQuestions: zdrp@kitani.ai`;
      await deps.mail(a.email, decision === 'approve' ? 'Your Kitani ZDR application is approved' : 'Your Kitani ZDR application', text)
        .catch(e => console.error('decision email', e));
    }
    return { ok: true };
  }

  /** Delete document ciphertext 30 days after a decision; withdraw applications left unreviewed for 60 days. */
  async function purgeExpired() {
    await deps.sql`DELETE FROM provider_operator_challenges WHERE expires_at <= now()`;
    await deps.sql`DELETE FROM provider_operator_sessions WHERE expires_at <= now()`;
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

  // Public gateway data for the miner guide (same-origin, so the portal CSP stays connect-src 'self').
  // Only fixed public paths are forwarded; a hotkey must be a valid SS58 address.
  async function subnet(path: string, hotkey: string | null): Promise<Response> {
    const hk = hotkey ?? '';
    if (hotkey !== null && !/^5[1-9A-HJ-NP-Za-km-z]{47}$/.test(hk)) throw bad('That is not a valid hotkey address.');
    const target = path === 'leaderboard' ? '/v1/subnet/leaderboard'
      : path === 'economics' ? '/v1/subnet/economics'
      : path === 'capacity' ? '/v1/subnet/leaderboard?view=capacity' + (hotkey !== null ? '&hotkey=' + hk : '')
      : /^hardware\/5[1-9A-HJ-NP-Za-km-z]{47}$/.test(path) ? '/v1/subnet/' + path : null;
    if (!target) return json({ error: 'Not found' }, 404);
    try {
      return json(await deps.gateway(target), 200, { 'cache-control': hotkey !== null || path.startsWith('hardware') ? 'no-store' : 'public, max-age=30' });
    } catch {
      return json({ error: 'Subnet data temporarily unavailable' }, 503);
    }
  }

  async function handle(r: Request): Promise<Response> {
    const url = new URL(r.url), p = url.pathname, m = r.method;
    if (m === 'GET' && (p === '/' || p === '/index.html')) return page('index.html', siteCsp);
    if (m === 'GET' && p === '/favicon.svg') return new Response(Bun.file(deps.publicDir + p), { headers: { ...headers, 'content-type': 'image/svg+xml' } });
    if (m === 'GET' && p === '/admin') return page('admin.html', adminCsp);
    if (m === 'GET' && (p === '/portal-ui.js' || p === '/kitani-sans.woff2' || p === '/inter-variable.woff2')) return new Response(Bun.file(deps.publicDir + p), { headers: { ...headers, 'content-type': p.endsWith('.js') ? 'text/javascript' : 'font/woff2' } });
    if (m === 'GET' && p === '/miner-guide.js') return new Response(Bun.file(deps.publicDir + p), { headers: { ...headers, 'content-type': 'text/javascript', 'cache-control': 'public, max-age=300' } });
    if (m === 'GET' && p.startsWith('/api/subnet/')) return subnet(p.slice('/api/subnet/'.length), url.searchParams.get('hotkey'));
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
    if (m === 'GET' && p === '/api/roster') {
      try {
        const state = await deps.gateway('/v1/subnet/leaderboard?view=capacity');
        const plan = state.preview ?? state.upcoming ?? state.active;
        if (!plan || !Array.isArray(plan.models) || !plan.models.length) throw new Error('missing roster');
        const label = plan === state.preview && !state.preview_frozen ? 'Provisional preview'
          : plan === state.active ? 'Current assignment' : 'Published assignment';
        return json({label, active: !!state.active, models: plan.models.map((row: any) => ({
          model: row.model, primary: row.primary - row.filledPrimary, reserve: row.reserve - row.filledReserve,
        }))}, 200, {'cache-control':'public, max-age=30'});
      } catch {
        return json({error:'Roster temporarily unavailable'}, 503);
      }
    }
    if (m === 'GET' && p === '/api/config') return json({ agreement_version: AGREEMENT_VERSION, email_login: !!deps.mail });
    if (m === 'GET' && p === '/api/account') return json(await account(url.searchParams.get('hotkey') ?? ''));
    if (p === '/api/operator' || p.startsWith('/api/operator/')) {
      if (m !== 'GET') {
        operator.checkWrite(r);
        const limit = p === '/api/operator/challenge' || p === '/api/operator/session' ? operatorLogin : operatorWrites;
        if (!limit.take(ip(r))) throw new HttpError(429, 'Too many attempts. Please try again later.');
      }
      if (m === 'POST' && p === '/api/operator/challenge') {
        if (!challengeBudget.take('portal')) throw new HttpError(429,'Too many wallet sign-ins. Please retry shortly.');
        return json(await operator.challenge((await r.json().catch(() => null))?.coldkey));
      }
      if (m === 'POST' && p === '/api/operator/session') {
        const res = await operator.login(await r.json().catch(() => null));
        return json({coldkey:res.coldkey},200,{'set-cookie':res.cookie});
      }
      if (m === 'DELETE' && p === '/api/operator/session') return json({ok:true},200,{'set-cookie':await operator.logout(r)});
      const actor = await operator.session(r);
      if (m === 'GET' && p === '/api/operator') return json(await operator.dashboard(actor.coldkey));
      if (p === '/api/operator/agreement') {
        if (m === 'GET') return json({version:managementVersion,text:deps.managementAgreement});
        if (m === 'POST') {
          const body = await r.json().catch(() => null);
          if (body?.version !== managementVersion || body?.accepted !== true) throw bad('Review and accept the current terms.');
          await operator.accept(deps.sql,actor);
          return json({ok:true});
        }
      }
      const toggle = p.match(/^\/api\/operator\/hotkeys\/([1-9A-HJ-NP-Za-km-z]{47,48})\/zdr$/);
      if (m === 'PUT' && toggle) return json(await operator.setEnabled(actor.coldkey,toggle[1],(await r.json().catch(() => null))?.enabled));
      throw new HttpError(404,'Not found.');
    }
    if (m === 'POST' && p === '/api/agreement/preview') {
      if (!operatorWrites.take(ip(r))) throw new HttpError(429,'Too many previews. Try again shortly.');
      const body = await r.json().catch(() => null);
      const hotkey = String(body?.hotkey ?? '');
      if (!validHotkey(hotkey)) throw bad('not a valid SS58 hotkey');
      operator.checkWrite(r);
      const actor = await operator.session(r);
      await operator.requireOwner(actor.coldkey, hotkey);
      const text = renderAgreement(deps.agreement, { ...details(body), hotkey, coldkey:actor.coldkey }, now());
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
        const rows = await deps.sql`SELECT a.id, a.hotkey, a.coldkey, a.status, a.legal_name, a.email, a.hosting_provider, a.models, a.created_at, a.id_submitted_at,
            a.reviewed_at, z.enabled AS zdr_enabled
          FROM provider_applications a LEFT JOIN subnet_zdr_providers z ON z.hotkey=a.hotkey
          WHERE ${status ? deps.sql`a.status=${status}` : deps.sql`a.status <> 'withdrawn'`}
          ORDER BY CASE a.status WHEN 'pending_review' THEN 0 WHEN 'awaiting_id' THEN 1 ELSE 2 END, a.created_at DESC, a.id
          LIMIT ${ADMIN_PAGE + 1} OFFSET ${offset}`;
        const more = rows.length > ADMIN_PAGE;
        return json({ applications: more ? rows.slice(0, ADMIN_PAGE) : rows, next_offset: more ? offset + ADMIN_PAGE : null });
      }
      const revoke = p.match(/^\/api\/admin\/coldkeys\/([1-9A-HJ-NP-Za-km-z]{47,48})\/revoke$/);
      if (m === 'POST' && revoke) {
        if (!validHotkey(revoke[1])) throw bad('Invalid coldkey.');
        const coldkey = revoke[1], body = await r.json().catch(() => null), note = String(body?.note ?? '').trim();
        if (!note || note.length > 2000) throw bad('Provide a review note of 1 to 2,000 characters.');
        const disabled = await deps.sql.begin(async tx => {
          await tx`UPDATE provider_applications SET status='rejected',reviewed_at=now(),reviewed_by=${email},review_note=${note} WHERE coldkey=${coldkey} AND status='approved'`;
          const disabled = await revokeColdkey(tx,coldkey);
          await tx`INSERT INTO provider_audit(actor,action,detail,ip) VALUES(${email},'coldkey_revoked',${coldkey+' '+note},${ip(r)})`;
          return disabled;
        });
        return json({ok:true,disabled});
      }
      const one = p.match(/^\/api\/admin\/applications\/([0-9a-f-]{36})(\/decision)?$/);
      if (one && m === 'GET' && !one[2]) {
        const [app] = await deps.sql`SELECT id, hotkey, coldkey, status, legal_name, entity, registration_number, address, email, hosting_provider, models,
            signer_name, signer_title, agreement_version, agreement_text, agreement_sha256, signed_at, signed_ip, signed_user_agent,
            coldkey_message, coldkey_signature, hotkey_message, hotkey_signature, id_document_type, id_submitted_at, reviewed_at, reviewed_by, review_note, created_at
          FROM provider_applications WHERE id=${one[1]}`;
        if (!app) throw new HttpError(404, 'no such application');
        const docs = await deps.sql`SELECT id, kind, mime, bytes, sha256, created_at, purged_at FROM provider_documents WHERE application_id=${one[1]} ORDER BY kind`;
        await audit(email, 'view_application', one[1], '', r);
        const registered_coldkey = !app.coldkey && app.status === 'pending_review'
          ? await operator.ownerOf(app.hotkey).catch(() => null) : null;
        return json({ application: {...app,registered_coldkey}, documents: docs });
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
        console.error('provider error', e instanceof Error ? e.name : 'unknown', (e as {errno?:string})?.errno ?? '');
        return json({ error: 'internal error' }, 500);
      }
    },
  };
}
