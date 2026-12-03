import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual, createPublicKey, verify as verifySig } from 'node:crypto';
import { cryptoWaitReady, decodeAddress, signatureVerify } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';

export const ready = cryptoWaitReady();
export const sha256hex = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');

export function validHotkey(address: string) {
  if (typeof address !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{47,48}$/.test(address)) return false;
  try { return decodeAddress(address).length === 32; } catch { return false; }
}

/** sr25519 signature by `hotkey` over `message`. Accepts raw signing and the `<Bytes>...</Bytes>` wrapping
 *  that browser wallets add. */
export async function verifyHotkeySignature(hotkey: string, message: string, signature: string) {
  await ready;
  if (!validHotkey(hotkey) || typeof signature !== 'string') return false;
  const sig = signature.trim().replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{128}$/.test(sig)) return false;
  const pub = u8aToHex(decodeAddress(hotkey));
  for (const m of [message, `<Bytes>${message}</Bytes>`]) {
    try { const r = signatureVerify(m, '0x' + sig, pub); if (r.isValid && r.crypto === 'sr25519') return true; } catch { /* next */ }
  }
  return false;
}

/** Short-lived, stateless challenges: the message carries its own expiry and an HMAC. */
export class Challenges {
  constructor(private key: Buffer, private now = () => Date.now(), private ttlMs = 30 * 60_000) {}
  issue(hotkey: string) {
    const expires = this.now() + this.ttlMs;
    const body = `kitani-provider/v1/apply|${hotkey}|${expires}`;
    return `${body}|${createHmac('sha256', this.key).update(body).digest('hex').slice(0, 32)}`;
  }
  check(hotkey: string, message: string) {
    const parts = typeof message === 'string' ? message.split('|') : [];
    if (parts.length !== 4 || parts[0] !== 'kitani-provider/v1/apply' || parts[1] !== hotkey) return false;
    const body = parts.slice(0, 3).join('|');
    const mac = createHmac('sha256', this.key).update(body).digest('hex').slice(0, 32);
    if (!safeEqual(mac, parts[3])) return false;
    return Number(parts[2]) >= this.now();
  }
}

export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** AES-256-GCM for identity documents. The 12-byte IV is stored; the 16-byte tag is appended to the ciphertext. */
export class Vault {
  constructor(private key: Buffer) { if (key.length !== 32) throw new Error('document key must be 32 bytes'); }
  seal(plain: Uint8Array, aad: string) {
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(Buffer.from(aad));
    return { iv, ciphertext: Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]) };
  }
  open(iv: Uint8Array, sealed: Uint8Array, aad: string) {
    const buf = Buffer.from(sealed), d = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv));
    d.setAAD(Buffer.from(aad)); d.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]);
  }
}

/** Signed admin session cookie value: base64url(json).hmac */
export class Sessions {
  constructor(private key: Buffer, private now = () => Date.now(), private ttlMs = 8 * 3600_000) {}
  issue(email: string) {
    const body = Buffer.from(JSON.stringify({ email, exp: this.now() + this.ttlMs })).toString('base64url');
    return `${body}.${createHmac('sha256', this.key).update(body).digest('base64url')}`;
  }
  read(token: string | undefined): string | null {
    if (!token) return null;
    const [body, mac] = token.split('.');
    if (!body || !mac || !safeEqual(mac, createHmac('sha256', this.key).update(body).digest('base64url'))) return null;
    try { const s = JSON.parse(Buffer.from(body, 'base64url').toString()); return s.exp > this.now() ? String(s.email) : null; }
    catch { return null; }
  }
}

/** Verifies a Google Identity Services ID token (RS256) for one client ID. */
export class GoogleVerifier {
  private keys: { at: number; jwks: any[] } | null = null;
  constructor(private clientId: string, private fetchJwks = async () => (await (await fetch('https://www.googleapis.com/oauth2/v3/certs')).json()).keys as any[],
    private now = () => Date.now()) {}
  private async jwks(kid: string) {
    if (!this.keys || this.now() - this.keys.at > 3600_000 || !this.keys.jwks.some(k => k.kid === kid))
      this.keys = { at: this.now(), jwks: await this.fetchJwks() };
    return this.keys.jwks.find(k => k.kid === kid);
  }
  async verify(token: string): Promise<{ email: string } | null> {
    if (!this.clientId || typeof token !== 'string') return null;
    const [h, p, s] = token.split('.');
    if (!h || !p || !s) return null;
    let header: any, payload: any;
    try { header = JSON.parse(Buffer.from(h, 'base64url').toString()); payload = JSON.parse(Buffer.from(p, 'base64url').toString()); }
    catch { return null; }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
    const jwk = await this.jwks(header.kid);
    if (!jwk) return null;
    const ok = verifySig('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
    if (!ok) return null;
    const t = this.now() / 1000;
    if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss) || payload.aud !== this.clientId
      || !(payload.exp > t) || !(payload.iat < t + 300) || payload.email_verified !== true || typeof payload.email !== 'string') return null;
    return { email: payload.email.toLowerCase() };
  }
}
