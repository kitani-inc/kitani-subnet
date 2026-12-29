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

test('quota and provider outages are distinct from auth failures, invalid input and cancellation',async()=>{
  const run=(status:number,signal=new AbortController().signal)=>moderateFreeBatch(['test'],signal,'fixture',
    (async()=>new Response(null,{status})) as unknown as typeof fetch);
  await expect(run(429)).rejects.toMatchObject({reason:'quota'});
  await expect(run(502)).rejects.toMatchObject({reason:'upstream'});
  for(const status of [400,401,403,422])await expect(run(status)).rejects.toMatchObject({status:503});
  await expect(run(429,AbortSignal.abort(new Error('cancelled')))).rejects.toThrow('cancelled');
});
