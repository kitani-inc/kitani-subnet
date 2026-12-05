import { expect, test } from 'bun:test';
import { Hub, OPEN, PRIVATE } from '../src/hub';
import type { Tier, Hello } from '../src/identity';

const model = 'test/model';

function setup(tier: Tier = 'open') {
  let seed = 132;
  const hub = new Hub({
    random: () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    },
    attestationTtlMs: 60_000, attestor: null, fingerprints: new Map(),
    isRegistered: () => true, events: { check() {} },
  });
  // Insert already-admitted sessions. Every session uses the same NAT address.
  function add(hotkey: string, owner: string, max = 1) {
    const slot = { max, active: 0, verified: true };
    const hello: Hello = { type: 'hello', hotkey, session_key: '', models: [{ id: model, max_concurrency: max }], tier, version: '0.2.4', signature: '' };
    hub['byHotkey'].set(hotkey, {
      owner, hello, state: 'serving', tier, models: new Map([[model, slot]]),
      ip: '127.0.0.1', nonce: '', socket: { send() {}, close() {} },
    });
    return slot;
  }
  function sample(count = 5000, fastest = false) {
    const picks = new Map<string, number>();
    for (let i = 0; i < count; i++) {
      const picked = hub.pick(model, tier === 'open' ? OPEN : PRIVATE, undefined, undefined, undefined, fastest);
      if (!picked) throw new Error('Expected an eligible miner');
      picks.set(picked, (picks.get(picked) ?? 0) + 1);
    }
    return picks;
  }
  return { hub, add, sample };
}

test('ten open hotkeys retain one owner share of new requests across ordinary and unexplored fastest picks', () => {
  for (const fastest of [false, true]) {
    for (const n of [1, 10]) {
      const { add, sample } = setup();
      for (let i = 0; i < n; i++) add('miner' + i, 'owner');
      add('peer', 'separate-owner');
      const picks = sample(5000, fastest);
      expect(picks.size).toBe(n + 1);
      expect(picks.get('peer')! / 5000).toBeGreaterThan(0.47);
      expect(picks.get('peer')! / 5000).toBeLessThan(0.53);
    }
  }
});

test('owner allocation follows strongest available key and distributes work according to its available slots', () => {
  const { add, sample } = setup();
  add('large', 'a', 4);
  add('small', 'a', 1);
  add('peer', 'b', 4);
  const picks = sample(5000);
  expect(picks.get('peer')! / 5000).toBeGreaterThan(0.47);
  expect(picks.get('peer')! / 5000).toBeLessThan(0.53);
  expect(picks.get('large')! / picks.get('small')!).toBeGreaterThan(3.3);
  expect(picks.get('large')! / picks.get('small')!).toBeLessThan(4.8);
});

test('one owner may fill all its eligible slots; degradation and explicit filters still apply per key', () => {
  const { hub, add } = setup();
  const a = add('a', 'owner');
  add('b', 'owner');
  const peer = add('peer', 'other');
  peer.active = 1;
  a.active = 1;
  expect(hub.pick(model, OPEN)).toBe('b');
  expect(hub.pick(model, OPEN, new Set(['b']))).toBeNull();
  expect(hub.pick(model, OPEN, undefined, new Set(['a']))).toBeNull();
  a.active = 0;
  for (let i = 0; i < 5; i++) hub['routeHealth'].record('b|' + model, true);
  for (let i = 0; i < 20; i++) expect(hub.pick(model, OPEN)).toBe('a');
  expect(hub.pick(model, OPEN, undefined, new Set(['b']))).toBe('b');
});

test('private sessions remain independently routable', () => {
  const { add, sample } = setup('private');
  for (let i = 0; i < 10; i++) add('private' + i, 'owner');
  add('peer', 'other');
  const picks = sample(5000);
  expect(picks.get('peer')! / 5000).toBeGreaterThan(0.07);
  expect(picks.get('peer')! / 5000).toBeLessThan(0.12);
});
