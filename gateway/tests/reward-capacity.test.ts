import { expect, test } from 'bun:test';
import { RewardCapacity, type CapacityWindow } from '../src/reward-capacity';
import { GPU_WORK_MAX_PRODUCTS, GPU_WORK_MS, type GpuWorkResult } from '../src/gpu-work';

function rig() {
  let now = 100_000;
  const saved: CapacityWindow[] = [];
  const sampler = new RewardCapacity(
    (w) => saved.push(w),
    () => now,
  );
  function miner(hotkey: string, busy = false, skew = 0) {
    const frames: Record<string, unknown>[] = [];
    return {
      hotkey,
      supportsWork: true,
      idle: !busy,
      frames,
      socket: {
        send(data: string) {
          frames.push(JSON.parse(data));
          now += skew;
        },
        close() {},
      },
    };
  }
  // Feed verified math outcomes independently of the wire protocol tests in gpu-work.test.ts.
  function finish(peer: ReturnType<typeof miner>, products: number, localFailure = false) {
    const result: GpuWorkResult = {
      nonce: 'fixture',
      status: 'verified',
      batch: 48,
      elapsedMs: GPU_WORK_MS,
      products,
      localFailure,
    };
    sampler['complete'](peer.socket, result);
    sampler['verifier'].cancel(peer.socket);
  }
  return { saved, sampler, miner, finish, advance: (ms: number) => { now += ms; } };
}
test('one common roster, unique live challenges, partial service coverage and cancellation', () => {
  const { saved, sampler, miner, finish } = rig();
  const a = miner('A'),
    b = miner('B'),
    c = miner('C');
  sampler.start([a, b, c]);
  sampler.start([a, b, c]);
  expect(a.frames).toHaveLength(1);
  expect(a.frames[0].nonce).not.toBe(b.frames[0].nonce);
  sampler.interrupt(c.socket);
  expect(c.frames[1]).toMatchObject({ type: 'gpu_work_cancel', nonce: c.frames[0].nonce });
  finish(a, 6);
  finish(b, 3);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ eligible: 3, attempted: 3, usable: true, rates: { A: 2, B: 1 } });
});
test('busy peers, duplicate identities, clock skew and local failures cannot fabricate weight', () => {
  for (const reason of ['busy', 'duplicate', 'skew', 'local']) {
    const { saved, sampler, miner, finish } = rig();
    const a = miner('A', false, reason === 'skew' ? 310 : 0),
      b = miner(reason === 'duplicate' ? 'A' : 'B', reason === 'busy');
    sampler.start([a, b]);
    if (reason === 'busy') expect(b.frames).toHaveLength(0);
    if (reason !== 'duplicate') {
      finish(a, GPU_WORK_MAX_PRODUCTS, reason === 'local');
      if (reason !== 'busy') finish(b, 3);
    }
    expect(saved).toHaveLength(1);
    expect(saved[0].usable).toBe(false);
    expect(saved[0].cappedHotkeys).toBeUndefined();
  }
});

test('a verified capped miner earns a lower bound and the uncapped peer keeps its sample', () => {
  const { saved, sampler, miner, finish } = rig();
  const a = miner('A'), b = miner('B');
  sampler.start([a,b]);
  finish(a,GPU_WORK_MAX_PRODUCTS);
  finish(b,30);
  expect(saved[0]).toMatchObject({usable:true,cappedHotkeys:['A'],rates:{A:128/3,B:10}});
});

test('only gateway-confirmed customer skips and live preemptions become neutral',()=>{
  const {saved,sampler,miner,finish}=rig();
  const a=miner('a'), b=miner('b'), c=miner('c'), d=miner('d'), e=miner('e');
  sampler.start([a,b,c,d,e,{...miner('paid',true),paidBusy:true},miner('probe',true),
    {...miner('unsupported',true),paidBusy:true,supportsWork:false}]);
  sampler.interrupt(c.socket,true);
  sampler.interrupt(d.socket);
  sampler.receive(e.socket,{type:'gpu_work_unavailable',nonce:e.frames[0].nonce});
  sampler.interrupt(e.socket,true);
  finish(a,6); finish(b,3);
  expect(saved[0].busyHotkeys).toEqual(['c','paid']);
});

test('unpaid skips require gateway evidence on a supported busy peer and never duplicate paid skips', () => {
  const { saved, sampler, miner } = rig();
  sampler.start([
    { ...miner('unpaid', true), unpaidBusy: true },
    { ...miner('both', true), paidBusy: true, unpaidBusy: true },
    { ...miner('unsupported', true), supportsWork: false, unpaidBusy: true },
    miner('unknown', true),
  ]);
  expect(saved[0]).toMatchObject({ busyHotkeys: ['both'], unpaidBusyHotkeys: ['unpaid'], rates: {} });
  const duplicate = { ...miner('same', true), unpaidBusy: true };
  sampler.start([duplicate, duplicate]);
  expect(saved[1].unpaidBusyHotkeys).toBeUndefined();
});

test('only a live unpaid preemption qualifies, even when cancelling the final challenge', () => {
  const { saved, sampler, miner } = rig();
  const a = miner('a'), b = miner('b'), c = miner('c'), d = miner('d'), e = miner('e');
  sampler.start([a, b, c, d, e]);
  sampler.receive(a.socket, { type: 'gpu_work_unavailable', nonce: a.frames[0].nonce });
  sampler.receive(b.socket, { type: 'gpu_work_commit', nonce: b.frames[0].nonce, roots: ['invalid'] });
  sampler.receive(c.socket, { type: 'gpu_work_commit', nonce: c.frames[0].nonce, roots: ['00'.repeat(32)] });
  expect(c.frames[1].type).toBe('gpu_work_open');
  for (const peer of [a, b, c]) sampler.interrupt(peer.socket, false, true);
  sampler.interrupt(d.socket, true, true);
  sampler.interrupt(e.socket, false, true);
  sampler.interrupt(e.socket, false, true);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ busyHotkeys: ['d'], unpaidBusyHotkeys: ['e'], rates: {} });
});

test('unpaid preemptions cannot excuse expired, skewed or undelivered challenges', () => {
  for (const ms of [GPU_WORK_MS, -1, 0]) {
    const { saved, sampler, miner, advance } = rig();
    const peer = miner('a');
    if (ms === 0) peer.socket.send = () => 0;
    sampler.start([peer]);
    advance(ms);
    sampler.interrupt(peer.socket, false, true);
    expect(saved[0].unpaidBusyHotkeys).toBeUndefined();
  }
});

test('paid cancellation protects a live opening but never stale, expired or uncommitted work',()=>{
  for (const [delay,commit,excuse] of [[300, true,true],[1600,true,false],[20001,true,false],[300,false,false]] as const){
    const {saved,sampler,miner,advance}=rig();
    const p=miner('p');
    sampler.start([p]);advance(GPU_WORK_MS);
    if(commit) sampler.receive(p.socket,{type:'gpu_work_commit',nonce:p.frames[0].nonce,roots:['00'.repeat(32)]});
    advance(delay);
    sampler.interrupt(p.socket,true);
    expect(saved[0].busyHotkeys??[]).toEqual(excuse?['p']:[]);
    expect(saved[0].rates).toEqual({});
  }
});

test('customer dispatch cannot cancel or excuse a pending local verification',()=>{
  const {saved,sampler,miner}=rig();
  const p=miner('p');
  sampler.start([p]);
  const round=sampler['verifier']['active'].get(p.socket)!;
  round.checking=new AbortController();
  sampler.interrupt(p.socket,true);
  expect(round.checking.signal.aborted).toBe(false);
  expect(saved).toHaveLength(0);
  sampler['verifier'].cancel(p.socket);
  expect(saved[0].busyHotkeys??[]).toEqual([]);
});
