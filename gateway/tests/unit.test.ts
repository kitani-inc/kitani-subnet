import { expect, test } from 'bun:test';
import { createPublicKey, verify } from 'node:crypto';
import { sr25519PairFromSeed, sr25519Sign, encodeAddress, cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { gpuType, nearPrimary, seededThresholds, hasReference, referenceCount, scoreFingerprint, scoreAny, loadFingerprints, positionsFromChunks, type Position } from '../src/verify';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Challenges, helloMessage, verifyHello, reportData } from '../src/identity';
import { computeWeights, signingKey } from '../src/scoring';
import { promptBand } from '../src/lib/tokens';
import { makeFingerprint, toyGenerate, PROMPTS } from './fake-miner';

const fp = makeFingerprint('m', 'real-weights', 8);
const run = (seed: string, noise = 0, n = 8) => new Map(fp.probes.map((p, i) => [p.id, toyGenerate(seed, PROMPTS[i], n, noise)]));

test('same weights pass the token-spread test', () => {
  const s = scoreFingerprint(fp, run('real-weights'));
  expect(s).toMatchObject({ pass: true, top1: 1, overlap: 1, distance: 0, compared: 24 });
});
test('small numeric noise (other GPU) still passes', () => {
  expect(scoreFingerprint(fp, run('real-weights', 0.2)).pass).toBe(true);
});
test('different weights fail', () => {
  const s = scoreFingerprint(fp, run('cheap-substitute'));
  expect(s.pass).toBe(false); expect(s.reason).toBe('spread_mismatch');
});
test('same greedy tokens but flattened distribution (quantised / tampered) fails', () => {
  const observed = run('real-weights');
  for (const ps of observed.values()) for (const p of ps) p.top = p.top.map(t => ({ ...t, logprob: t.logprob * 0.3 }));
  const s = scoreFingerprint(fp, observed);
  expect(s.top1).toBe(1); expect(s.pass).toBe(false);
});
test('a GPU-class reference lets that hardware pass without loosening the primary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-'));
  const gpu = makeFingerprint('m', 'other-gpu-kernels', 8);
  writeFileSync(join(dir, 'm.json'), JSON.stringify(fp));
  writeFileSync(join(dir, 'm@rtx5090.json'), JSON.stringify(gpu));
  const loaded = loadFingerprints(dir).get('m')!;
  expect(loaded.variants?.map(v => v.hardware)).toEqual(['rtx5090']);
  const onGpu = new Map(fp.probes.map((p, i) => [p.id, toyGenerate('other-gpu-kernels', PROMPTS[i], 8)]));
  expect(scoreFingerprint(fp, onGpu).pass).toBe(false);
  expect(scoreAny(loaded, onGpu)).toMatchObject({ pass: true, reference: 'rtx5090' });
  expect(scoreAny(loaded, run('real-weights'))).toMatchObject({ pass: true, reference: 'primary' });
  expect(scoreAny(loaded, run('cheap-substitute')).pass).toBe(false);
  writeFileSync(join(dir, 'm@bad.json'), JSON.stringify({ ...gpu, probes: gpu.probes.slice(1) }));
  expect(() => loadFingerprints(dir)).toThrow(/probes differ/);
});
test('missing logprobs fail', () => {
  const observed = run('real-weights'); observed.set('p1', []);
  expect(scoreFingerprint(fp, observed)).toMatchObject({ pass: false, reason: 'no_logprobs:p1' });
});
test('early divergence counts against top1', () => {
  const observed = run('real-weights');
  const p0 = observed.get('p0')!; p0[0] = { token: 'zzz', top: p0[0].top };
  const s = scoreFingerprint(fp, observed);
  expect(s.top1).toBeCloseTo(16 / 24); expect(s.pass).toBe(false);
});
test('too short replies fail', () => {
  const s = scoreFingerprint(makeFingerprint('m', 'w', 2), new Map(makeFingerprint('m', 'w', 2).probes.map(p => [p.id, p.positions])));
  expect(s).toMatchObject({ pass: false, reason: 'too_few_positions' });
});
test('positionsFromChunks reads OpenAI streaming logprobs and skips junk', () => {
  const got = positionsFromChunks([{ choices: [{ logprobs: { content: [{ token: 'a', top_logprobs: [{ token: 'a', logprob: -1 }, { token: 5 }] }] } }] }, null, { choices: [] }]);
  expect(got).toEqual([{ token: 'a', top: [{ token: 'a', logprob: -1 }] }] as Position[]);
});

test('challenges are one-time and expire', () => {
  let t = 0; const c = new Challenges(1000, () => t);
  const a = c.issue(); expect(c.consume(a)).toBe(true); expect(c.consume(a)).toBe(false);
  const b = c.issue(); t = 2000; expect(c.consume(b)).toBe(false);
  expect(c.consume('nope')).toBe(false);
});
test('hello signatures bind nonce, hotkey, session key and models', async () => {
  await cryptoWaitReady();
  const pair = sr25519PairFromSeed(new Uint8Array(32).fill(7)), other = sr25519PairFromSeed(new Uint8Array(32).fill(8));
  const h = { hotkey: encodeAddress(pair.publicKey, 42), session_key: 'a'.repeat(64), models: [{ id: 'm', max_concurrency: 2 }] };
  const hello = { type: 'hello' as const, ...h, version: '1', signature: u8aToHex(sr25519Sign(helloMessage('n1', h), pair)) };
  expect(await verifyHello('n1', hello)).toBe(true);
  expect(await verifyHello('n2', hello)).toBe(false);                                         // replay on another challenge
  expect(await verifyHello('n1', { ...hello, models: [{ id: 'm', max_concurrency: 200 }] })).toBe(false);
  expect(await verifyHello('n1', { ...hello, session_key: 'b'.repeat(64) })).toBe(false);
  expect(await verifyHello('n1', { ...hello, hotkey: encodeAddress(other.publicKey, 42) })).toBe(false);
  expect(await verifyHello('n1', { ...hello, signature: 'zz' })).toBe(false);
  expect(await verifyHello('n1', { ...hello, models: [] })).toBe(false);
  expect(await verifyHello('n1', { ...hello, tier: 'open' })).toBe(false);                    // tier is signed
  const open = { ...h, tier: 'open' as const };
  expect(await verifyHello('n1', { type: 'hello', ...open, version: '1', signature: u8aToHex(sr25519Sign(helloMessage('n1', open), pair)) })).toBe(true);
  expect(await verifyHello('n1', { type: 'hello', ...h, tier: 'gold' as any, version: '1', signature: u8aToHex(sr25519Sign(helloMessage('n1', { ...h, tier: 'gold' as any }), pair)) })).toBe(false);
});
test('report_data is 64 bytes and nonce-bound', () => {
  expect(reportData('a', 'k')).toHaveLength(128); expect(reportData('a', 'k')).not.toBe(reportData('b', 'k'));
});

test('weights: 30% uptime, 70% paid usage, gates zero out cheaters', () => {
  const checks = [
    { hotkey: 'A', kind: 'liveness', ok: true }, { hotkey: 'A', kind: 'liveness', ok: true },
    { hotkey: 'B', kind: 'liveness', ok: true }, { hotkey: 'B', kind: 'liveness', ok: false },
    { hotkey: 'C', kind: 'liveness', ok: true }, { hotkey: 'C', kind: 'verify', ok: false },
  ];
  const { weights, stats } = computeWeights(checks, [{ hotkey: 'A', usd: 3 }, { hotkey: 'B', usd: 1 }, { hotkey: 'C', usd: 100 }], 'OWNER');
  expect(stats.C.gated).toBe(true);
  const w = Object.fromEntries(weights.map(x => [x.hotkey, x.weight]));
  expect(w.C).toBeUndefined();
  expect(w.A).toBeCloseTo((0.3 * (1 / 1.5) + 0.65 * 0.75) / 0.95); expect(w.B).toBeCloseTo((0.3 * (0.5 / 1.5) + 0.65 * 0.25) / 0.95);
  expect(weights.reduce((a, x) => a + x.weight, 0)).toBeCloseTo(1);
});
test('verification work earns 5%; a lying verifier or a caught miner is gated', () => {
  const live = (h: string) => ({ hotkey: h, kind: 'liveness', ok: true });
  const { weights } = computeWeights([live('A'), live('B'), live('C'), { hotkey: 'C', kind: 'verifier', ok: false }, live('D'), { hotkey: 'D', kind: 'spot', ok: false }],
    [{ hotkey: 'A', usd: 1 }, { hotkey: 'B', usd: 1 }], 'O', [{ hotkey: 'A', n: 3 }, { hotkey: 'C', n: 9 }]);
  const w = Object.fromEntries(weights.map(x => [x.hotkey, x.weight]));
  expect(w.C).toBeUndefined(); expect(w.D).toBeUndefined();
  expect(w.A).toBeCloseTo(0.15 + 0.325 + 0.05); expect(w.B).toBeCloseTo(0.15 + 0.325);
});
test('a failed admission test does not gate the epoch; a failed re-check does', () => {
  const live = (h: string) => ({ hotkey: h, kind: 'liveness', ok: true });
  const { stats } = computeWeights([live('A'), { hotkey: 'A', kind: 'admission', ok: false }, live('B'), { hotkey: 'B', kind: 'verify', ok: false }],
    [{ hotkey: 'A', usd: 1 }, { hotkey: 'B', usd: 1 }], 'OWNER');
  expect(stats.A.gated).toBe(false);
  expect(stats.B.gated).toBe(true);
});
test('one customer counts for at most a quarter of the epoch revenue, scaled across the miners it used', () => {
  const live = (h: string) => ({ hotkey: h, kind: 'liveness', ok: true });
  const served = [{ hotkey: 'A', usd: 6, customer: 'whale' }, { hotkey: 'B', usd: 2, customer: 'whale' },
    { hotkey: 'B', usd: 1, customer: 'k1' }, { hotkey: 'C', usd: 1, customer: 'k2' }];
  const { stats } = computeWeights([live('A'), live('B'), live('C')], served, 'OWNER');
  expect(stats.A.usd).toBeCloseTo(1.875);   // whale spent 8 of 10: counted as 2.5, split 6:2
  expect(stats.B.usd).toBeCloseTo(1.625);
  expect(stats.C.usd).toBeCloseTo(1);
  const single = computeWeights([live('A'), live('B')], [{ hotkey: 'A', usd: 3, customer: 'only' }, { hotkey: 'B', usd: 1, customer: 'only' }], 'OWNER');
  expect(single.weights.find(w => w.hotkey === 'A')!.weight).toBeGreaterThan(single.weights.find(w => w.hotkey === 'B')!.weight);
});

test('no qualifying miner burns to owner; served without liveness is gated', () => {
  expect(computeWeights([], [], 'OWNER').weights).toEqual([{ hotkey: 'OWNER', weight: 1 }]);
  expect(computeWeights([], [{ hotkey: 'X', usd: 5 }], 'OWNER').weights).toEqual([{ hotkey: 'OWNER', weight: 1 }]);
});
test('epoch signing key produces verifiable ed25519 signatures', () => {
  const k = signingKey('11'.repeat(32));
  const { sign } = require('node:crypto');
  const sig = sign(null, Buffer.from('x'), k.key);
  const pub = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(k.publicHex, 'hex')]), format: 'der', type: 'spki' });
  expect(verify(null, Buffer.from('x'), pub, sig)).toBe(true);
  expect(verify(null, Buffer.from('y'), pub, sig)).toBe(false);
});

test('RTX PRO 6000 editions are one GPU type', () => {
  expect(gpuType('rtxpro6000blackwellserveredition')).toBe('rtxpro6000');
  expect(gpuType('rtxpro6000blackwellmaxqworkstationeditio')).toBe('rtxpro6000');
  expect(gpuType('rtx5090')).toBe('rtx5090');
  expect(hasReference({ ...fp, variants: [{ ...fp, hardware: 'rtxpro6000blackwellserveredition' }] }, 'rtxpro6000blackwellworkstationedition')).toBe(true);
});

test('a second reference of a GPU type counts toward that type', () => {
  expect(gpuType('rtx5090ref2')).toBe('rtx5090');
  expect(gpuType('rtxpro6000blackwellserveredref2')).toBe('rtxpro6000');
  const fp: any = { model: 'm', max_tokens: 1, thresholds: {}, probes: [], variants: [{ hardware: 'rtx5090' }, { hardware: 'rtx5090ref2' }, { hardware: 'b200' }] };
  expect(referenceCount(fp, 'rtx5090')).toBe(2);
  expect(referenceCount(fp, 'h100')).toBe(0);
});
test('seeded references have looser limits', () => {
  expect(seededThresholds({ top1: 0.85, overlap: 0.85, distance: 0.25 })).toEqual({ top1: 0.75, overlap: 0.82, distance: 0.5 });
});

test('a tool call whose argument tokens arrive without logprobs (vLLM < 0.31) is not missing_logprobs, and is billed in full', () => {
  const { TokenCounter } = require('../src/app');
  const c = new TokenCounter();
  const args = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => i), opts: { deep: true, n: 1.5 } });
  c.add({ choices: [{ delta: { content: 'Sure.' }, logprobs: { content: [{ token: 'Sure', top_logprobs: [] }, { token: '.', top_logprobs: [] }] } }] });
  c.add({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'run', arguments: args } }] }, logprobs: { content: Array.from({ length: 10 }, () => ({ token: 'x', top_logprobs: [] })) } }] });
  expect(c.missingLogprobs()).toBe(false);
  expect(c.count()).toBeGreaterThanOrEqual(Math.ceil(Buffer.byteLength('Sure.' + 'run' + args) / 4));
  const cheat = new TokenCounter();
  cheat.add({ choices: [{ delta: { content: 'word '.repeat(100) } }] });
  expect(cheat.missingLogprobs()).toBe(true);
});

test('prompt band: digits count per character, the band brackets an exact count and caps inflation', () => {
  const tk = { count: (t: string) => [...t].length };                // digit-level tokenizer, like Qwen
  const band = promptBand({ model: 'm', messages: [{ role: 'user', content: '7'.repeat(480) }] } as any, tk);
  expect(band.floor).toBe(480);
  expect(band.ceiling).toBeGreaterThanOrEqual(524);                  // vLLM's real count for this prompt fits
  expect(band.ceiling).toBeLessThan(800);
  const tools = promptBand({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] } as any, tk);
  expect(tools.ceiling - tools.floor).toBeGreaterThan(1024);         // room for a template's tool instructions
});

test('a model can loosen the bounds for seeding a new GPU reference, but a different model still fails', () => {
  const drifted = run('real-weights', 3), loose = { ...fp, seed_bounds: { top1: 0.4, overlap: 0.7, distance: 0.85 } };
  expect(nearPrimary(fp, drifted)).toBe(false);
  expect(nearPrimary(loose, drifted)).toBe(true);
  expect(nearPrimary(loose, run('cheap-substitute'))).toBe(false);
});

test('work-based scoring is invariant to splitting equal-reliability work and idle identities', () => {
  const weight = (count: number, usd: number) => {
    const keys = Array.from({length: count}, (_, i) => 'M' + i);
    const checks = [...keys, 'peer'].map(hotkey => ({hotkey, kind: 'liveness', ok: true}));
    const served = [...keys.map(hotkey => ({hotkey, usd: usd / count})), {hotkey: 'peer', usd}];
    return computeWeights(checks, served, 'OWNER', [], true).weights;
  };
  expect(weight(1, 10).find(w => w.hotkey === 'peer')!.weight).toBeCloseTo(0.5);
  expect(weight(5, 10).find(w => w.hotkey === 'peer')!.weight).toBeCloseTo(0.5);
  expect(weight(5, 0)).toEqual([{hotkey: 'OWNER', weight: 1}]);
});
