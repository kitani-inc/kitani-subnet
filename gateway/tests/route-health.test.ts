import {expect, test} from 'bun:test';
import {RouteHealth, generatedDelta, decodeRate} from '../src/route-health';
test('timeouts require a recent sample, are scoped per pair and expire', () => {
  let now = 0;
  const h = new RouteHealth(()=>now);
  for (const timeout of [true,true,true,false]) h.record('a/m',timeout);
  expect(h.summary('a/m').deprioritized).toBe(false);
  h.record('a/m',false);
  expect(h.summary('a/m')).toMatchObject({attempts:5,timeouts:3,timeout_rate:0.6,deprioritized:true});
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

test('eligible completed samples and errors drive recent quality',()=>{
  const h = new RouteHealth(()=>1000);
  expect(decodeRate(7,200)).toBeUndefined();
  expect(decodeRate(20,50)).toBeUndefined();
  expect(decodeRate(20,500)).toBe(40);
  for(let i=0;i<5;i++) h.record('h/m',false,false,40,200);
  expect(h.summary('h/m')).toMatchObject({median_decode_tps:40,service_ms:1000,decode_samples:5});
  for(let i=0;i<5;i++) h.record('h/m',false,true);
  expect(h.summary('h/m').deprioritized).toBe(true);
});

test('roster quality counts failed dispatches once and expires old evidence',()=>{
  let now=0;
  const health=new RouteHealth(()=>now);
  for(let i=0;i<19;i++)health.record('miner/model',false,false,32,200);
  health.record('miner/model',true,true);
  expect(health.qualification('miner/model')).toEqual({attempts:20,failed:1,failure_rate:0.05,service_ms:1200,deprioritized:true});
  now=86_400_000;
  expect(health.qualification('miner/model')).toEqual({attempts:0,failed:0,failure_rate:null,service_ms:null,deprioritized:false});
});
