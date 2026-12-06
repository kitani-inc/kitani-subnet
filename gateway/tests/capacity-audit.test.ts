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
