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

import {cachedTextChecks,ModerationOutage} from '../src/free-moderation';

test('exact clears only, preserve positions, recheck edited windows and blocked results',async()=>{
  const calls:string[][]=[];
  const run=cachedTextChecks(async input=>{calls.push(input);return input.map(t=>t==='blocked');});
  const s=new AbortController().signal;
  await run(['prefix','tail'],s);
  expect(await run(['prefix','blocked','tail','edited'],s)).toEqual([false,true,false,false]);
  await run(['prefix','blocked'],s);
  await run(['prefix','tail'],s);
  expect(calls).toEqual([['prefix','tail'],['blocked','edited'],['blocked']]);
  await expect(run(['prefix'],AbortSignal.abort())).rejects.toThrow();
});
test('quota skips and malformed results never prime cache, TTL and size bounded',async()=>{
  let n=0,time=0;
  const run=cachedTextChecks(async()=>{n++;if(n===1)throw new ModerationOutage('quota');return n===2?[]:[false];},()=>time,1);
  const check=(t='a')=>run([t],new AbortController().signal);
  await expect(check()).rejects.toThrow('quota');
  await expect(check()).rejects.toMatchObject({status:503});
  await check();await check();expect(n).toBe(3);
  time=900000;await check();await check('b');await check();expect(n).toBe(6);
});

test('appending a turn rechecks the overlapping tail, edits invalidate both adjacent windows',async()=>{
  const sizes:number[]=[];
  const run=cachedTextChecks(async input=>{sizes.push(input.length);return input.map(()=>false);});
  const check=(text:string)=>run([text.slice(0,6000),text.slice(5500)],new AbortController().signal);
  const history='x'.repeat(8000);
  await check(history);
  await check(history+'new turn');
  await check(history.slice(0,5700)+'y'+history.slice(5701)+'new turn');
  expect(sizes).toEqual([2,1,2]);
});
