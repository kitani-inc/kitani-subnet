import {expect,test} from 'bun:test';
import {essayWindows,runEssayPair} from '../src/essay-audit';
import type {Hub} from '../src/hub';

const count = {count:(text:string) => text.length};
test('timed windows use visible tokens, exclude peer prefill and require recovery', () => {
  const points = [{at:100,end:10},{at:1100,end:110},{at:1600,end:120},{at:2600,end:165},{at:2700,end:170},{at:3700,end:265}];
  const result = essayWindows(points,'x'.repeat(265),count,1100,1600,2600,2700);
  expect([result.before?.tps,result.during?.tps,result.after?.tps]).toEqual([100,45,95]);
  expect(result.slowdown).toBe(true);
  expect(essayWindows(points.slice(0,-1),'x'.repeat(265),count,1100,1600,2600,2700).slowdown).toBeNull();
  expect(essayWindows(points,'x'.repeat(265),count,1100,1600,1610,2700).during).toBeNull();
});

test('offline, busy and legacy peers are skipped in both directions before dispatch',async () => {
  for (const state of [{version:'0.2.2',active:0,peer:'shared'}, {version:'0.2.5',active:1,peer:'shared'}, {version:'0.2.5',active:0,peer:null}]) {
    const hub = {auditPeer:() => state.peer,supportState:() => ({serving:true,tier:'open',version:state.version,
      supportsServingProbe:true,models:[{id:'test/model',verified:true,max:2,active:state.active}]})} as unknown as Hub;
    const result = await runEssayPair(hub,{keys:['a','b'],model:'test/model'},count,()=>false);
    expect(result.forward.streams).toBe(0);
    expect(result.reverse.streams).toBe(0);
    expect(result.forward.status).toBe(result.reverse.status);
  }
});

test('loss of the idle session interrupts the stream and yields no throughput verdict',async () => {
  let eligible = true;
  const hub = {auditPeer:()=>'shared',supportState:()=>({serving:true,tier:'open',version:'0.2.5',supportsServingProbe:true,
    models:[{id:'test/model',verified:true,max:2,active:eligible?0:1}]}),capacityObservation:()=>({uninterrupted:()=>eligible}),
    async *serveCapacityProbe(_key:string,_body:unknown,signal:AbortSignal) {
      yield {choices:[{delta:{content:'Cats'}}]};
      eligible=false;
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      throw Error('preempted');
    },
  } as unknown as Hub;
  const result = await runEssayPair(hub,{keys:['a','b'],model:'test/model'},count,()=>false);
  expect(result.forward).toMatchObject({status:'customer_or_route_interruption',streams:1});
  expect(result.reverse).toMatchObject({status:'routes_busy',streams:0});
});
