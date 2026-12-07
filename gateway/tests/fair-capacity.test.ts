import { expect, test } from 'bun:test';
import { allocateRewards } from '../src/miner-rewards';
import { fairScores } from '../src/fair-capacity';
import { qualifiedRates, serviceProfiles, type ServingWindow } from '../src/serving-capacity';
import { Hub, OPEN } from '../src/hub';
import type { Hello } from '../src/identity';

const model = 'qwen/test';
const epoch = 100;
type Endpoint = { key: string; device: string; owner: string };

// One physical backend grows its total decode rate with batch size, from
// 100 tok/s at 5 active streams to its 150 tok/s plateau. Aliases share it.
function measured(endpoints: Endpoint[], budget: number) {
  const lanes = endpoints.map(
    (_, i) => Math.floor(budget / endpoints.length) + (i < budget % endpoints.length ? 1 : 0),
  );
  const load = new Map<string, number>();
  endpoints.forEach((e, i) => load.set(e.device, (load.get(e.device) ?? 0) + lanes[i]));
  return {
    budget,
    rates: Object.fromEntries(
      endpoints.map((e, i) => {
        const active = load.get(e.device)!;
        return [
          e.key,
          (Math.min(150, active * (e.device.startsWith('outside') ? 150 : 20)) * lanes[i]) / active,
        ];
      }),
    ),
  };
}

function replay(count: number, devices: number, owners: number, peerCount: number) {
  const candidates = Array.from({ length: count }, (_, i) => ({
    key: 'miner' + i,
    device: 'gpu' + (i % devices),
    owner: 'wallet' + (i % owners),
  }));
  const peers = Array.from({ length: peerCount }, (_, i) => ({
    key: 'peer' + i,
    device: 'outside' + i,
    owner: 'independent' + i,
  }));
  const fleet = [...candidates, ...peers];
  // Independent GPUs saturate at 8 streams in this scenario. A 64-lane
  // fleet alone can represent eight at saturation; for the larger comparison
  // use faster-saturating cards (4 streams), keeping identical outside peers.
  function wave(n: number) {
    if (devices !== 8) return measured(fleet, n);
    const result = measured(fleet, n);
    for (const [i, e] of fleet.entries()) {
      const lanes = Math.floor(n / fleet.length) + (i < n % fleet.length ? 1 : 0);
      result.rates[e.key] = Math.min(150, lanes * 50);
    }
    return result;
  }
  const low = devices === 8 ? 32 : 16;
  const row = (slot: number) => {
    const w: ServingWindow = {
      observedSlot: slot - 1,
      model,
      complete: true,
      checked: true,
      waves: [wave(low), wave(low * 2)],
    };
    return {
      slot,
      eligible: fleet.length,
      attempted: 0,
      verified: 0,
      usable: false,
      rates: { serving_v1: w },
    };
  };
  const profiles = serviceProfiles([row(397), row(399)], epoch);
  const stats = Object.fromEntries(fleet.map((e) => [e.key, { uptime: 1, gated: false }]));
  const { scores } = fairScores(profiles, stats, new Map(fleet.map((e) => [e.key, e.owner])), 'burn');
  expect(scores).not.toBeNull();
  const rewards = allocateRewards(
    1_000_000_000n,
    [...scores!].map(([hotkey, capacity]) => ({ hotkey, capacity, cash: 0n, debit: 0n })),
    'burn',
    new Map(),
    1e9,
  );
  let seed = 132;
  const hub = new Hub({
    attestor: null,
    attestationTtlMs: 1000,
    fingerprints: new Map(),
    events: { check() {} },
    isRegistered: () => true,
    fairRouting: () => profiles,
    random: () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32,
  });
  for (const e of fleet) {
    const hello: Hello = {
      type: 'hello',
      hotkey: e.key,
      session_key: '',
      models: [{ id: model, max_concurrency: 256 }],
      tier: 'open',
      version: '0.2.5',
      signature: '',
    };
    hub['byHotkey'].set(e.key, {
      owner: e.owner,
      hello,
      state: 'serving',
      tier: 'open',
      ip: 'same-nat',
      nonce: '',
      socket: { send() {}, close() {} },
      models: new Map([[model, { max: 256, active: 0, verified: true }]]),
    });
  }
  let selected = 0;
  for (let i = 0; i < 10_000; i++) if (hub.pick(model, OPEN)?.startsWith('miner')) selected++;
  return {
    selected,
    base: rewards.accounts.filter((a) => a.hotkey.startsWith('miner')).reduce((n, a) => n + a.base, 0n),
  };
}

test('eight independent GPUs under one or eight coldkeys receive identical ordinary picks and money', () => {
  const one = replay(8, 8, 1, 2),
    eight = replay(8, 8, 8, 2);
  expect(eight).toEqual(one);
  expect(one.base).toBe(600_000_000n);
  expect(one.selected / 10_000).toBeCloseTo(0.8, 1);
});

test('one saturated backend split across hotkeys cannot increase its total picks or capacity budget in the replay', () => {
  const unsplit = replay(1, 1, 1, 1),
    split = replay(2, 1, 2, 1);
  expect(split.selected).toBe(unsplit.selected);
  expect(split.base).toBeLessThanOrEqual(unsplit.base);
  expect(unsplit.base - split.base).toBeLessThanOrEqual(2n);
  expect(unsplit.base).toBe(375_000_000n);
  expect(unsplit.selected / 10_000).toBeCloseTo(0.5, 1);
});

test('rising batching throughput, partial rosters and unchecked output stay out of payouts', () => {
  const w: ServingWindow = {
    observedSlot: 397,
    model,
    complete: true,
    checked: true,
    waves: [
      { budget: 4, rates: { a: 80, b: 80 } },
      { budget: 8, rates: { a: 150, b: 150 } },
    ],
  };
  expect(qualifiedRates(w)).toBeUndefined();
  w.waves[0].rates = { a: 150, b: 150 };
  expect(qualifiedRates({ ...w, checked: false })).toBeUndefined();
  expect(qualifiedRates({ ...w, complete: false })).toBeUndefined();
  const row = { slot: 398, eligible: 2, attempted: 2, verified: 2, usable: true, rates: { serving_v1: w } };
  expect(serviceProfiles([row, row], epoch).rounds).toBe(0);
  const profiles = serviceProfiles(
    [row, { ...row, slot: 399, rates: { serving_v1: { ...w, observedSlot: 398 } } }],
    epoch,
  );
  expect(profiles.rounds).toBe(2);
  const stats = {
    a: { uptime: 1, gated: false },
    b: { uptime: 1, gated: false },
    newcomer: { uptime: 1, gated: false },
  };
  expect(
    fairScores(profiles, stats, new Map(Object.keys(stats).map((k) => [k, 'same'])), 'burn').scores,
  ).toBeNull();
  const fallback = new Map([
    ['a', 100],
    ['b', 300],
    ['newcomer', 600],
  ]);
  const partial = fairScores(
    profiles,
    stats,
    new Map(Object.keys(stats).map((k) => [k, 'same'])),
    'burn',
    fallback,
  );
  expect(partial.scores).toEqual(
    new Map([
      ['a', 200],
      ['b', 200],
      ['newcomer', 600],
    ]),
  );
  expect(serviceProfiles([row], epoch + 5).rounds).toBe(0);
});
