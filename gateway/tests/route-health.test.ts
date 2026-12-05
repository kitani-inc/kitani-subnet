import {expect, test} from 'bun:test';
import {RouteHealth, generatedDelta} from '../src/route-health';
test('timeouts require a recent sample, are scoped per pair and expire', () => {
  let now = 0;
  const h = new RouteHealth(()=>now);
  for (const timeout of [true,true,true,false]) h.record('a/m',timeout);
  expect(h.summary('a/m').deprioritized).toBe(false);
  h.record('a/m',false);
  expect(h.summary('a/m')).toEqual({attempts:5,timeouts:3,timeout_rate:0.6,deprioritized:true});
  expect(h.summary('b/m').timeout_rate).toBeNull();
  for(let i=0;i<32;i++) h.record('a/m',false);
  expect(h.summary('a/m').attempts).toBe(32);
  expect(h.summary('a/m').timeout_rate).toBe(0);
  now+=300000;
  expect(h.summary('a/m').attempts).toBe(0);
});
test('first generated delta excludes bookkeeping',()=>{
  for(const delta of [{role:'assistant'},{content:''},{tool_calls:{}},{}])
    expect(generatedDelta({choices:[{delta}]})).toBe(false);
  for(const delta of [{content:'hi'},{reasoning_content:'h'},{tool_calls:[{function:{arguments:'{'}}]}])
    expect(generatedDelta({choices:[{delta}]})).toBe(true);
});
