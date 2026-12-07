import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { approvedLegacyFileHashes } from '../src/legacy-document-files';
import type { SumsubConfig } from '../src/sumsub';

const config: SumsubConfig = {environment:'sandbox', level:'test', token:'sbx:fake', secret:'synthetic-secret',
  webhookSecret:'another-synthetic-secret', identityKey:Buffer.alloc(32,2), sandboxColdkeys:new Set()};
const id = 'a'.repeat(24);

test('hashes the original approved ID sides and skips selfies and rejected sides', async () => {
  const urls:string[] = [];
  const request = async (url:string,init:RequestInit) => {
    urls.push(url); expect(init.redirect).toBe('error'); expect(new Headers(init.headers).get('x-app-access-sig')).toMatch(/^[a-f0-9]{64}$/);
    if (url.endsWith('/requiredIdDocsStatus')) return Response.json({
      IDENTITY:{reviewResult:{reviewAnswer:'GREEN'},imageIds:[24,25,26],imageReviewResults:{25:{reviewAnswer:'RED'}}},
      SELFIE:{imageIds:[27]},
    });
    return new Response(url.endsWith('/24')?'front':'back');
  };
  expect(await approvedLegacyFileHashes(config,id,request)).toEqual(['front','back'].map(bytes=>createHash('sha256').update(bytes).digest('hex')));
  expect(urls.map(x=>x.split('/').at(-1))).toEqual(['requiredIdDocsStatus','24','26']);
});

test('inconclusive identity evidence or an upstream permission error blocks the comparison', async () => {
  for (const data of [{}, {IDENTITY:{reviewResult:{reviewAnswer:'RED'},imageIds:[1]}},
    {IDENTITY:{reviewResult:{reviewAnswer:'GREEN'},imageIds:['nonnumeric']}},
    {IDENTITY:{reviewResult:{reviewAnswer:'GREEN'},imageIds:[1],imageReviewResults:{1:{reviewAnswer:'RED'}}}}]) {
    await expect(approvedLegacyFileHashes(config,id,async()=>Response.json(data))).rejects.toThrow();
  }
  await expect(approvedLegacyFileHashes(config,id,async url => url.endsWith('/requiredIdDocsStatus')
    ? Response.json({IDENTITY:{reviewResult:{reviewAnswer:'GREEN'},imageIds:[1]}}) : new Response('',{status:403}))).rejects.toThrow();
});
