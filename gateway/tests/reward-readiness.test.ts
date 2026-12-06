import { expect, test } from 'bun:test';
import { Hub } from '../src/hub';
import { readinessEvidence, readinessShares } from '../src/reward-readiness';
import { countVersionSamples } from '../src/version-weights';

const alice = '5' + 'A'.repeat(47), bob = '5' + 'B'.repeat(47);
const up = { uptime: 1, gated: false };
const sample = (hotkey: string, coldkey: string | undefined, ms: number | undefined, ok = true) => ({
  hotkey, kind: 'liveness', ok, detail: readinessEvidence(coldkey, ms, '0.2.5'),
});
const observations = (hotkey: string, coldkey: string, ...ttfts: number[]) =>
  ttfts.map(ms => sample(hotkey, coldkey, ms));

test('splitting a coldkey across ten identical hotkeys preserves its total provisional allowance', () => {
  const checks = observations('other', bob, 90, 100, 110);
  const stats: Record<string, typeof up> = { other: up };
  for (let i = 0; i < 10; i++) {
    checks.push(...observations('key' + i, alice, 100, 100, 100));
    stats['key' + i] = up;
  }
  const result = readinessShares(checks, stats, 'burn');
  expect(result.groups).toBe(2);
  expect(result.shares.get('other')).toBeCloseTo(0.5);
  for (let i = 0; i < 10; i++) expect(result.shares.get('key' + i)).toBeCloseTo(0.05);
});

test('an owner earns its best hotkey readiness, split in proportion to member readiness', () => {
  const checks = [...observations('a', alice, 1, 1, 1), ...observations('b', alice, 10_000, 9_000, 8_000)];
  const r = readinessShares(checks, { a: up, b: up }, 'burn');
  expect(r.shares.get('a')).toBeCloseTo(2 / 3);
  expect(r.shares.get('b')).toBeCloseTo(1 / 3);
});

test('missing probes, role-only responses and persistent slowness leave budget unearned; one slow outlier does not', () => {
  const checks = [...observations('a', alice, 100, 200, 100_000), ...observations('b', bob, 8_000, 9_000, 10_000),
    sample('b', bob, undefined), sample('b', bob, undefined, false)];
  const r = readinessShares(checks, { a: up, b: { ...up, uptime: 0.4 } }, 'burn');
  expect(r.shares.get('a')).toBe(0.5);
  // 4 raw successes out of 10 expected, 3 generated, slow fallback floor of 50%.
  expect(r.shares.get('b')).toBeCloseTo(0.3 * 0.5 / 2);
  expect(readinessShares([sample('a', alice, undefined)], { a: up }, 'burn').shares.size).toBe(0);
});

test('unknown owner earns no sample; ownership conflict excludes the key; gated and burn hotkeys are skipped', () => {
  const checks = [...observations('a', alice, 10, 10, 10), sample('a', undefined, 10),
    sample('mixed', alice, 10), sample('mixed', bob, 10), sample('unknown', undefined, 10),
    sample('burn', alice, 90), sample('gated', bob, 90),
    { ...sample('changed', alice, 10), detail: readinessEvidence(undefined, 10, '0.2.5', true) },
    sample('changed', alice, 10)];
  const r = readinessShares(checks, { a: up, mixed: up, unknown: up, burn: up, gated: { ...up, gated: true }, changed: up }, 'burn');
  expect(r.groups).toBe(1);
  expect([...r.shares]).toEqual([['a', 0.75]]);
});

test('the version cut understands both legacy evidence and new observations and reads no other field as a version', () => {
  const checks = [sample('x', alice, 10), { ...sample('x', alice, 10), detail: 'miner_version=0.2.1' },
    { ...sample('x', alice, 10), detail: readinessEvidence(alice, 10, 'not-a-version') }];
  expect(countVersionSamples(checks).get('x')).toEqual({ current: 1, outdated: 1, unknown: 1 });
  expect(readinessShares([{ ...checks[0], detail: 'miner_version=0.2.5' }], { x: up }, 'burn').shares.size).toBe(0);
});

async function probe(frames: Record<string, unknown>[], currentOwner?: string, end = true) {
  const events: { ok: boolean; detail: string }[] = [];
  const hub = new Hub({
    attestor: null, fingerprints: new Map(), attestationTtlMs: 1_000, requestTimeoutMs: 80,
    isRegistered: () => currentOwner ? { owner: currentOwner } : false,
    events: { check(_key, _kind, ok, _model, detail) { events.push({ ok, detail: detail! }); } },
  });
  const socket = {
    close() {},
    send(data: string) {
      const { type, id } = JSON.parse(data);
      if (type !== 'serve') return;
      queueMicrotask(async () => {
        for (const delta of frames) {
          await hub.message(socket, JSON.stringify({ type: 'chunk', id, data: { choices: [{ delta }] } }));
        }
        if (end) await hub.message(socket, JSON.stringify({ type: 'done', id }));
      });
    },
  };
  const session = {
    hello: { type: 'hello' as const, hotkey: 'miner', version: '0.2.5', session_key: '', models: [], signature: '' },
    owner: alice, socket, state: 'serving' as const, ip: '', nonce: '', tier: 'open' as const,
    models: new Map([['model', { max: 1, active: 0, verified: true }]]),
  };
  hub['byHotkey'].set('miner', session);
  hub['sessions'].set(socket, session);
  await hub.liveness('miner');
  return events[0];
}

test('liveness independently checks registered owner and distinguishes role frames, actual output, timeout and transfer', async () => {
  expect(await probe([{ role: 'assistant' }], alice, false)).toEqual({ ok: true, detail: readinessEvidence(alice, undefined, '0.2.5') });
  expect((await probe([{ role: 'assistant' }, { content: 'hello' }], alice)).detail).toMatch(new RegExp(alice + ',\\d+$'));
  expect((await probe([{ content: 'hello' }], bob)).detail).toContain('readiness_v1=!,');
  expect((await probe([{ content: 'hello' }])).detail).toContain('readiness_v1=-,');
  expect(await probe([], alice)).toEqual({ ok: false, detail: readinessEvidence(alice, undefined, '0.2.5') });
});
