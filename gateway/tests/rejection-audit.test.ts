import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RejectionAudit,rejectionDetail} from '../src/rejection-audit';

test('diagnostics allow only fixed labels, survive reopening and expire',()=>{
  const dir=mkdtempSync(join(tmpdir(),'audit400-')), path=join(dir,'audit.sqlite');
  let now=Date.now();
  const a=new RejectionAudit(path,()=>now);
  a.record({hotkey:'miner',reason:'invalid_schema',parameter:'tools',source:'miner'},'client_rejection');
  a.record({hotkey:'miner',reason:'bad: PRIVATE',parameter:'tools.PRIVATE',source:'miner'},'exhausted');
  expect(rejectionDetail(['unsupported'],{secret:'PRIVATE'})).toEqual({reason:'unknown',parameter:'unknown'});
  a.close();
  const b=new Database(path,{readonly:true});
  expect(b.query('select reason,parameter from upstream_400 order by id').all()).toEqual([
    {reason:'invalid_schema',parameter:'tools'},{reason:'unknown',parameter:'unknown'}]);
  expect(JSON.stringify(b.query('select * from upstream_400').all())).not.toContain('PRIVATE');
  now+=72*3600_000;
  new RejectionAudit(path,()=>now).close();
  expect(b.query('select * from upstream_400').all()).toHaveLength(0);
  b.close();rmSync(dir,{recursive:true});
});
