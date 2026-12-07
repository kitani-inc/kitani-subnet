import { chmodSync, existsSync, unlinkSync } from 'node:fs';

export type AuditPair = {keys: [string, string]; model: string; profile?: 'cat-essay' | 'live-stream'};
export function startCapacityAudit(peer: (key: string) => string | null | undefined,
  probe: (pair: AuditPair, signal?: AbortSignal) => Promise<unknown>, socket = '/run/kitani-audit/gateway.sock',
  observe?: (pairs: AuditPair[], signal: AbortSignal) => Promise<unknown>) {
  // Private directory owned by the gateway user, local to this container.
  if (existsSync(socket)) unlinkSync(socket);
  let nextProbe = 0;
  const server = Bun.serve({unix:socket, maxRequestBodySize:4096, async fetch(req, listener) {
    const path = new URL(req.url).pathname;
    if (req.method !== 'POST' || !(['/peers','/pair'].includes(path) || path==='/observe' && observe)) return new Response(null,{status:404});
    const body = await req.json().catch(() => null);
    const validKey=(k:unknown)=>typeof k==='string' && /^[1-9A-HJ-NP-Za-km-z]{48}$/.test(k);
    const validModel=(m:unknown)=>typeof m==='string' && m.length<=180 && /^[\w.-]+\/[\w.-]+$/.test(m);
    if (path==='/observe' && observe) {
      const groups=body?.groups;
      if (!Array.isArray(groups) || !groups.length || groups.length>2 || !groups.every(g=>Array.isArray(g?.keys) &&
        g.keys.length>=2 && g.keys.length<=10 && g.keys.every(validKey) && Array.isArray(g.models) &&
        g.models.length>=1 && g.models.length<=4 && g.models.every(validModel) && new Set(g.models).size===g.models.length))
        return new Response(null,{status:400});
      const all=groups.flatMap(g=>g.keys);
      if (new Set(all).size!==all.length) return new Response(null,{status:400});
      const pairs: AuditPair[]=[];
      for (const group of groups) for (const target of group.keys) for (const other of group.keys)
        if (target!==other) for (const model of group.models) pairs.push({keys:[target,other],model});
      if (pairs.length>512) return new Response(null,{status:400});
      if (Date.now()<nextProbe) return new Response(null,{status:429,headers:{'Retry-After':String(Math.ceil((nextProbe-Date.now())/1000))}});
      listener.timeout(req,80);
      nextProbe=Date.now()+60_000;
      return Response.json(await observe(pairs,req.signal));
    }
    const keys = body?.keys;
    if (!Array.isArray(keys) || !keys.length || keys.length > 32 || new Set(keys).size !== keys.length ||
        !keys.every(validKey)) return new Response(null,{status:400});
    if (path === '/peers') return Response.json(keys.map(hotkey => ({hotkey,peer:peer(hotkey) ?? null})));
    if (keys.length !== 2 || !validModel(body.model))
      return new Response(null,{status:400});
    if (body.profile !== undefined && body.profile !== 'cat-essay' && body.profile !== 'live-stream') return new Response(null,{status:400});
    if (Date.now() < nextProbe) return new Response(null,{status:429,headers:{'Retry-After':String(Math.ceil((nextProbe-Date.now())/1000))}});
    listener.timeout(req, 80);
    nextProbe = Date.now() + 60_000;
    console.info(JSON.stringify({event:'operator_capacity_test',keys,model:body.model}));
    return Response.json(await probe({keys:[keys[0],keys[1]],model:body.model,...(body.profile ? {profile:body.profile} : {})},req.signal));
  }});
  chmodSync(socket,0o600);
  return server;
}
