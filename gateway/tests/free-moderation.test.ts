import {expect,test} from 'bun:test';
import {moderateFreeBatch} from '../src/free-moderation';

test('only the free moderation endpoint receives text, with complete per-input decisions', async () => {
  const categories = Object.fromEntries(['sexual/minors','illicit','illicit/violent','self-harm/instructions','harassment/threatening','hate/threatening'].map(k=>[k,false]));
  const run=(result:unknown)=>moderateFreeBatch(['hello'],new AbortController().signal,'fixture', (async (url,options)=>{
    expect(url).toBe('https://api.openai.com/v1/moderations');
    expect(JSON.parse(String(options?.body))).toEqual({input:['hello'],model:'omni-moderation-latest'});
    return Response.json(result);
  }) as typeof fetch);
  await expect(run({results:[{categories}]})).resolves.toEqual([false]);
  await expect(run({results:[{categories:{...categories,illicit:true}}]})).resolves.toEqual([true]);
  await expect(run({results:[]})).rejects.toMatchObject({status:503});
  await expect(run({results:[{categories:{}}]})).rejects.toMatchObject({status:503});
});
