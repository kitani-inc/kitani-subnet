import { chmodSync, existsSync, unlinkSync } from 'node:fs';

export type AuditPair = {keys: [string, string]; model: string; profile?: 'cat-essay'};
export function startCapacityAudit(peer: (key: string) => string | null | undefined,
  probe: (pair: AuditPair, signal?: AbortSignal) => Promise<unknown>, socket = '/run/kitani-audit/gateway.sock') {
  // Private directory owned by the gateway user, local to this container.
  if (existsSync(socket)) unlinkSync(socket);
  let nextProbe = 0;
  const server = Bun.serve({unix:socket, maxRequestBodySize:4096, async fetch(req, listener) {
    const path = new URL(req.url).pathname;
    if (req.method !== 'POST' || !['/peers','/pair'].includes(path)) return new Response(null,{status:404});
    const body = await req.json().catch(() => null);
    const keys = body?.keys;
    if (!Array.isArray(keys) || !keys.length || keys.length > 32 || new Set(keys).size !== keys.length ||
        !keys.every(k => typeof k === 'string' && /^[1-9A-HJ-NP-Za-km-z]{48}$/.test(k))) return new Response(null,{status:400});
    if (path === '/peers') return Response.json(keys.map(hotkey => ({hotkey,peer:peer(hotkey) ?? null})));
    if (keys.length !== 2 || typeof body.model !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(body.model) || body.model.length > 180)
      return new Response(null,{status:400});
    if (body.profile !== undefined && body.profile !== 'cat-essay') return new Response(null,{status:400});
    if (Date.now() < nextProbe) return new Response(null,{status:429,headers:{'Retry-After':String(Math.ceil((nextProbe-Date.now())/1000))}});
    listener.timeout(req, 80);
    nextProbe = Date.now() + 60_000;
    console.info(JSON.stringify({event:'operator_capacity_test',keys,model:body.model}));
    return Response.json(await probe({keys:[keys[0],keys[1]],model:body.model,...(body.profile ? {profile:body.profile} : {})},req.signal));
  }});
  chmodSync(socket,0o600);
  return server;
}
