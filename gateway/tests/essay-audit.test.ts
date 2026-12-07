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

test('skipped reservations return a reason for both directions without dispatch',async () => {
  for (const reason of ['preemptible_probe_unavailable','routes_busy','offline_or_draining','offline_or_peer_group_changed']) {
    const hub = {reserveEssayPair:() => reason} as unknown as Hub;
    const result = await runEssayPair(hub,{keys:['a','b'],model:'test/model'},count,()=>false);
    expect(result.forward.streams).toBe(0);
    expect(result.reverse.streams).toBe(0);
    expect([result.forward.status,result.reverse.status]).toEqual([reason,reason]);
  }
});

test('loss of the idle session interrupts the stream and yields no throughput verdict',async () => {
  let eligible = true;
  const hub = {reserveEssayPair:() => () => true,capacityObservation:()=>({uninterrupted:()=>eligible}),
    async *serveCapacityProbe(_key:string,_body:unknown,signal:AbortSignal) {
      yield {choices:[{delta:{content:'Cats'}}]};
      eligible=false;
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      throw Error('preempted');
    },
  } as unknown as Hub;
  const result = await runEssayPair(hub,{keys:['a','b'],model:'test/model'},count,()=>false);
  expect(result.forward).toMatchObject({status:'customer_or_route_interruption',streams:1});
  expect(result.reverse).toMatchObject({status:'customer_or_route_interruption',streams:0});
});

test('cancelling while existing work drains releases the reservation before either direction starts',async () => {
  const operator = new AbortController();
  let reserved: AbortSignal | undefined;
  const hub = {
    reserveEssayPair(_keys: string[], _model: string, audit: AbortController) {
      reserved = audit.signal;
      return () => false;
    },
  } as unknown as Hub;
  const running = runEssayPair(hub,{keys:['a','b'],model:'test/model'},count,()=>false,operator.signal);
  operator.abort();
  expect(reserved?.aborted).toBe(true);
  const result = await running;
  for (const direction of [result.forward,result.reverse]) {
    expect(direction).toMatchObject({status:'operator_cancelled',streams:0});
  }
});

test('normal completion of both directions releases the reservation even when samples are too short',async () => {
  let reservation: AbortSignal | undefined;
  const targets: string[] = [];
  const hub = {
    reserveEssayPair(_keys: string[], _model: string, audit: AbortController) {
      reservation = audit.signal;
      return () => true;
    },
    capacityObservation: () => ({uninterrupted: () => true}),
    async *serveCapacityProbe(key: string) {
      expect(reservation?.aborted).toBe(false);
      targets.push(key);
      yield {choices:[{delta:{content:'Cats'},finish_reason:'stop'}]};
    },
  } as unknown as Hub;
  const result = await runEssayPair(hub,{keys:['a','b'],model:'test/model'},count,()=>false);
  expect(targets).toEqual(['a','b']);
  expect(reservation?.aborted).toBe(true);
  for (const direction of [result.forward,result.reverse]) {
    expect(direction.status).toBe('insufficient_overlap_or_recovery');
  }
});
