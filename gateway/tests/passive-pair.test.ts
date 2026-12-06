import {expect,test} from 'bun:test';
import {PassivePair} from '../src/passive-pair';

function scenario() {
  let t=0, tokens=0, status='', holds=0;
  const meter=new PassivePair('a','m',()=>{holds++; return true;},reason=>{status=reason;},()=>t);
  const at=(time:number,count:number)=>{t=time; tokens=count;};
  const start=(key:string,active:number)=>meter.start(key,'m',()=>tokens,active);
  return {meter,at,start,status:()=>status,holds:()=>holds};
}

test('all three rates use counts from the same target and exclude peer prefill',()=>{
  const s=scenario(), a=s.start('a',0)!;
  s.at(100,2); a.output();
  s.at(1100,102);const b=s.start('b',1)!;
  s.at(2100,182); b.output();
  s.at(2900,221); b.output(); s.at(3100,232); b.end(true);
  s.at(4100,322); a.output();
  expect(s.holds()).toBe(1); expect(s.status()).toBe('measured');
  expect(s.meter.reading).toEqual({before:{tokens:100,ms:1000,tps:100},during:{tokens:50,ms:1000,tps:50},after:{tokens:90,ms:1000,tps:90}});
});
test('cancellation, other streams, and missing tokenizer samples never produce a reading',()=>{
  const s=scenario(), a=s.start('a',0)!;
  s.at(10,1);a.output();
  s.at(1200,33);expect(s.meter.start('b','m',undefined,1)).toBeUndefined();
  expect(s.start('b',1)).toBeUndefined();expect(s.holds()).toBe(0);
  const u=scenario(), stream=u.start('a',0)!;
  u.at(10,1);stream.output();u.at(1000,30);
  const peer=u.start('b',1)!;peer.output();peer.end(false);
  expect(u.status()).toBe('insufficient_peer_decode');expect(u.meter.reading).toBeUndefined();
  const w=scenario();
  w.meter.start('a','m',()=>{throw Error('unavailable');},0)!.output();
  expect(w.status()).toBe('counter_unavailable');
});
test('a new customer stream yields an active hold and the next target request cannot stand in for recovery',()=>{
  const s=scenario(), old=s.start('a',0)!;
  s.at(10,1);old.output();s.at(1200,80);
  s.start('b',1)!.output();
  old.end(true);
  expect(s.status()).toBe('target_ended_before_recovery');expect(s.meter.reading).toBeUndefined();
  s.start('a',1);
  expect(s.status()).toBe('other_work_started');
});
