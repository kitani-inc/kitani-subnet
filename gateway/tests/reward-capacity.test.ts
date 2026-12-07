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
  return { saved, sampler, miner, finish };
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
