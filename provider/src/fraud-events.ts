import { BlockList, isIP } from 'node:net';
import type { SQL } from 'bun';
import { sha256hex, type Sessions } from './crypto';

// Caddy overwrites X-Kitani-Peer with its direct peer, and the provider port is private.
// Source: https://www.cloudflare.com/ips/ . Unknown proxies contribute no location.
const edge = new BlockList();
for (const range of [
  '173.245.48.0/20','103.21.244.0/22','103.22.200.0/22','103.31.4.0/22','141.101.64.0/18','108.162.192.0/18',
  '190.93.240.0/20','188.114.96.0/20','197.234.240.0/22','198.41.128.0/17','162.158.0.0/15','104.16.0.0/13',
  '104.24.0.0/14','172.64.0.0/13','131.0.72.0/22','2400:cb00::/32','2606:4700::/32','2803:f800::/32',
  '2405:b500::/32','2405:8100::/32','2a06:98c0::/29','2c0f:f248::/32',
]) {
  const [address, bits] = range.split('/');
  edge.addSubnet(address, Number(bits), isIP(address) === 6 ? 'ipv6' : 'ipv4');
}
export function kycClient(r: Request) {
  const peer = r.headers.get('x-kitani-peer') ?? '';
  const isEdge = !!isIP(peer) && edge.check(peer,isIP(peer)===6?'ipv6':'ipv4');
  const candidate = isEdge ? r.headers.get('cf-connecting-ip') : peer;
  const cc = isEdge ? r.headers.get('cf-ipcountry') : null;
  return {
    ip: candidate && isIP(candidate) ? candidate : null,
    country: cc && /^[A-Z]{2}$/.test(cc) && cc!=='XX' ? cc : null,
    browser: (r.headers.get('user-agent') ?? '').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,300),
  };
}

// This opaque cookie is an observation, never an authentication factor.
const deviceCookie='__Host-kitani_fraud_device';
const devices=new WeakMap<Request,{known:string|null;cookie:string|null}>();
export function prepareDevice(r:Request,sessions:Sessions) {
  const raw=(r.headers.get('cookie')??'').split(';').map(s=>s.trim()).find(s=>s.startsWith(deviceCookie+'='))?.slice(deviceCookie.length+1);
  const known=sessions.readDevice(raw);
  // Only a returned server-issued cookie is evidence of continuity. A disabled
  // cookie or new device remains unknown for this observation.
  devices.set(r,{known,cookie:known?null:sessions.issueDevice()});
}

export function attachDevice(r:Request,response:Response) {
  const device=devices.get(r)?.cookie;
  if(device && (response.ok || response.status===302))
    response.headers.append('set-cookie',deviceCookie+'='+device+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=604800');
  return response;
}

function sourceOrigin(raw:string|null) {
  if(!raw) return null;
  try {
    const u=new URL(raw);
    return ['https:','http:'].includes(u.protocol) ? u.origin.slice(0,256) : null;
  } catch {return null;}
}
export function previewLabel(r:Request) {
  const ua=r.headers.get('user-agent')??'';
  if(/TelegramBot/i.test(ua)) return 'telegram_preview';
  if(/Discordbot|Slackbot|WhatsApp|facebookexternalhit|Facebot|Twitterbot|LinkedInBot|SkypeUriPreview|Iframely|Embedly|vkShare|TeamsPreview/i.test(ua)) return 'link_preview';
  return /prefetch|preview|prerender/i.test([r.headers.get('purpose'),r.headers.get('sec-purpose'),r.headers.get('x-purpose')].join(' ')) ? 'browser_prefetch' : null;
}
type Event = {coldkey?:string|null; binding?:string|null; attempt?:string|null; labels?:string[]; network?:string[]};
const id=(kind:string,value?:string|null)=>value ? sha256hex('kitani-fraud-v1/'+kind+'/'+value) : null;

export async function fraudEvent(sql:SQL,r:Request|null,type:string,data:Event={}) {
  const client=r ? kycClient(r) : null;
  const device=r && type!=='kyc_link_preview' ? devices.get(r)?.known : null;
  // Only Sumsub's verified API decision supplies network categories. Arbitrary
  // forwarded ASN, organisation, VPN or region headers are deliberately ignored.
  await sql`INSERT INTO public.kitani_fraud_events(event_type,coldkey,session_id,device_id,correlation_id,
    client_ip,country,user_agent,referrer,risk_labels,network_risk)
    VALUES(${type},${data.coldkey??null},${id('session',data.binding)},${id('device',device)},${id('attempt',data.attempt)},
    ${client?.ip??null},${client?.country??null},${client?.browser||null},${sourceOrigin(r?.headers.get('referer')??null)},
    string_to_array(${data.labels?.join(',')??''},','),${data.network?.join(',')||null})`;
}

export async function logPreview(sql:SQL,r:Request,label:string) {
  const url=new URL(r.url), ref=url.pathname==='/kyc/pair' && url.searchParams.get('ref');
  let linked;
  if(ref && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) {
    [linked]=await sql`SELECT a.id,a.coldkey FROM provider_kyc_handoffs h JOIN provider_kyc_attempts a ON a.id=h.attempt_id
      WHERE h.id=${ref} AND NOT h.revoked AND h.expires_at>now() AND a.expires_at>now()`;
  }
  await fraudEvent(sql,r,'kyc_link_preview',{coldkey:linked?.coldkey,attempt:linked?.id,labels:[label]});
}
