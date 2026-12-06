import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCapacityAudit } from '../src/capacity-audit';

test('private audit socket distinguishes offline peers and limits targeted tests',async () => {
  const dir = mkdtempSync(join(tmpdir(),'capacity-audit-')), socket = join(dir,'audit.sock');
  const keys = ['5'.repeat(48),'6'.repeat(48)], model = 'example/model';
  const server = startCapacityAudit(k => k === keys[0] ? '192.0.2.1' : null,async pair => pair,socket);
  const post = (path:string,body:unknown) => fetch('http://localhost'+path,{unix:socket,method:'POST',body:JSON.stringify(body)});
  try {
    expect(statSync(socket).mode & 0o777).toBe(0o600);
    expect((await (await post('/peers',{keys})).json()).map((v:{peer:string|null}) => v.peer)).toEqual(['192.0.2.1',null]);
    expect((await post('/pair',{keys:[keys[0],keys[0]],model})).status).toBe(400);
    expect(await (await post('/pair',{keys,model})).json()).toEqual({keys,model});
    expect((await post('/pair',{keys,model})).status).toBe(429);
  } finally { await server.stop(true); rmSync(dir,{recursive:true,force:true}); }
});

test('passive watches expand only within nominated groups, validate keys, and share the private rate limit',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'passive-audit-')), socket=join(dir,'gateway.sock');
  const a='5'.repeat(48), b='6'.repeat(48), c='7'.repeat(48), d='8'.repeat(48);
  const server=startCapacityAudit(()=>null,async()=>null,socket,async pairs=>pairs);
  const send=(groups:unknown)=>fetch('http://localhost/observe',{unix:socket,method:'POST',body:JSON.stringify({groups})});
  try {
    expect((await send([{keys:[a,a],models:['m/test']}])).status).toBe(400);
    expect((await send([{keys:[a,b],models:['m/test']},{keys:[b,c],models:['m/test']}])).status).toBe(400);
    const rows=await (await send([{keys:[a,b],models:['m/test']},{keys:[c,d],models:['m/test']}])).json();
    expect(rows.map((r:{keys:string[]})=>r.keys)).toEqual([[a,b],[b,a],[c,d],[d,c]]);
    expect((await send([{keys:[a,b],models:['m/test']}])).status).toBe(429);
  } finally {await server.stop(true);rmSync(dir,{recursive:true,force:true});}
});
