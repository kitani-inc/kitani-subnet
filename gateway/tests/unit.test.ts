import { expect, test } from 'bun:test';
import { createPublicKey, verify } from 'node:crypto';
import { sr25519PairFromSeed, sr25519Sign, encodeAddress, cryptoWaitReady } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { gpuType, nearPrimary, seededThresholds, hasReference, referenceCount, scoreFingerprint, scoreAny, loadFingerprints, positionsFromChunks, type Position } from '../src/verify';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Challenges, helloMessage, verifyHello, reportData } from '../src/identity';
import { computeWeights, customerLimit, expectedLivenessChecks, signingKey } from '../src/scoring';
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
test('one customer counts for at most a quarter of the counted revenue (water-filled), scaled across the miners it used', () => {
  const live = (h: string) => ({ hotkey: h, kind: 'liveness', ok: true });
  const served = [{ hotkey: 'A', usd: 60, customer: 'whale' }, { hotkey: 'B', usd: 20, customer: 'whale' },
    { hotkey: 'B', usd: 4, customer: 'k1' }, { hotkey: 'C', usd: 4, customer: 'k2' }, { hotkey: 'C', usd: 4, customer: 'k3' }, { hotkey: 'A', usd: 4, customer: 'k4' }];
  const { stats } = computeWeights([live('A'), live('B'), live('C')], served, 'OWNER');
  const whale = stats.A.usd - 4 + stats.B.usd - 4, total = stats.A.usd + stats.B.usd + stats.C.usd;
  expect(whale / total).toBeCloseTo(0.25);                     // the old single pass left the whale at 55%
  expect(stats.A.usd - 4).toBeCloseTo(3 * (stats.B.usd - 4));  // split 60:20, like its spending
  expect(stats.C.usd).toBeCloseTo(8);
  const single = computeWeights([live('A'), live('B')], [{ hotkey: 'A', usd: 3, customer: 'only' }, { hotkey: 'B', usd: 1, customer: 'only' }], 'OWNER');
  expect(single.weights.find(w => w.hotkey === 'A')!.weight).toBeGreaterThan(single.weights.find(w => w.hotkey === 'B')!.weight);
});
test('customerLimit: water-filling, nobody over the cap, and equal counting when there are too few customers', () => {
  expect(customerLimit([1, 1, 1, 1])).toBe(Infinity);
  const c = customerLimit([1, 1, 1, 1, 96]);
  expect(c / (4 + c)).toBeCloseTo(0.25);
  expect(customerLimit([8, 1, 1])).toBe(1);
  expect(customerLimit([])).toBe(Infinity);
});
test('jobs with no known customer are one customer, not exempt from the cap', () => {
  const live = (h: string) => ({ hotkey: h, kind: 'liveness', ok: true });
  const served = [{ hotkey: 'A', usd: 90 }, { hotkey: 'B', usd: 4, customer: 'k1' }, { hotkey: 'B', usd: 4, customer: 'k2' }, { hotkey: 'B', usd: 4, customer: 'k3' }];
  const { stats } = computeWeights([live('A'), live('B')], served, 'OWNER');
  expect(stats.A.usd / (stats.A.usd + stats.B.usd)).toBeCloseTo(0.25);
});
test('the cap is set over qualifying miners only: a gated miner\'s traffic does not loosen it', () => {
  const live = (h: string) => ({ hotkey: h, kind: 'liveness', ok: true });
  const served = [{ hotkey: 'A', usd: 50, customer: 'whale' }, ...['k1', 'k2', 'k3'].map(k => ({ hotkey: 'B', usd: 5, customer: k })),
    ...Array.from({ length: 20 }, (_, i) => ({ hotkey: 'G', usd: 10, customer: 'g' + i }))];
  const { stats } = computeWeights([live('A'), live('B'), live('G'), { hotkey: 'G', kind: 'spot', ok: false }], served, 'OWNER');
  expect(stats.G.gated).toBe(true);
  expect(stats.A.usd / (stats.A.usd + stats.B.usd)).toBeCloseTo(0.25);
});
test('uptime counts missing liveness checks: one check in an epoch is not 100% up', () => {
  const live = (h: string, ok = true) => ({ hotkey: h, kind: 'liveness', ok });
  const checks = [...Array.from({ length: 14 }, () => live('FULL')), ...Array.from({ length: 12 }, () => live('UPDATED')), live('BRIEF')];
  const { stats, weights } = computeWeights(checks, [], 'OWNER', [], false, expectedLivenessChecks(360, 300));
  expect(expectedLivenessChecks(360, 300)).toBe(12);
  expect(stats.FULL.uptime).toBe(1);
  expect(stats.UPDATED.uptime).toBe(1);                              // missed two checks draining for an auto-update: no loss
  expect(stats.BRIEF.uptime).toBeCloseTo(1 / 12);
  const w = Object.fromEntries(weights.map(x => [x.hotkey, x.weight]));
  expect(w.FULL / w.BRIEF).toBeCloseTo(12);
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
  expect(gpuType('rtxpro5000blackwell')).toBe('rtxpro5000');   // both PRO 5000 editions share one reference
  expect(gpuType('rtxpro5000')).toBe('rtxpro5000');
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

test('chunkPositions: only well-formed entries of choice 0, at most MAX_POSITIONS_PER_CHUNK per chunk', () => {
  const { chunkPositions, MAX_POSITIONS_PER_CHUNK } = require('../src/verify');
  const ok = { token: 'a', logprob: -0.5, top_logprobs: [{ token: 'a', logprob: -0.5 }, { token: 'b', logprob: 2 }, { token: 'c', logprob: NaN }] };
  expect(chunkPositions({ choices: [{ logprobs: { content: [ok, null, 5, { token: 1 }, { token: 'x', logprob: 'bad' }, { token: 'y', logprob: Infinity }] } }] }))
    .toEqual([{ token: 'a', top: [{ token: 'a', logprob: -0.5 }] }]);
  expect(chunkPositions({ choices: [{}, { logprobs: { content: [ok] } }] })).toEqual([]);
  expect(chunkPositions({ choices: [{ logprobs: { content: Array.from({ length: 5000 }, () => ok) } }] })).toHaveLength(MAX_POSITIONS_PER_CHUNK);
});
test('billing: junk logprob entries are not positions; repeating a tool name does not add markup allowance', () => {
  const { TokenCounter } = require('../src/app');
  const junk = new TokenCounter();
  junk.add({ choices: [{ delta: { content: 'x' }, logprobs: { content: Array.from({ length: 1000 }, () => ({})) } }] });
  expect(junk.source()).toBe('text');
  const repeat = new TokenCounter(), once = new TokenCounter();
  for (let i = 0; i < 50; i++) repeat.add({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: i ? '' : 'f', arguments: 'a' } }] } }] });
  repeat.add({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'f' } }] } }] });
  once.add({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'f', arguments: 'a'.repeat(50) } }] } }] });
  const pad = (c: any) => c.add({ choices: [{ delta: {}, logprobs: { content: Array.from({ length: 400 }, () => ({ token: 'p', logprob: -1 })) } }] });
  pad(repeat); pad(once);
  expect(repeat.count()).toBe(once.count());                        // one call, however many chunks repeat its name (was +16 each)
  const hidden = new TokenCounter();                                 // tool calls only, and no logprobs at all
  hidden.add({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'f', arguments: JSON.stringify({ q: 'x'.repeat(100) }) } }] } }] });
  expect(hidden.missingLogprobs()).toBe(true);
  const few = new TokenCounter();                                    // vLLM 0.27: a long tool call can carry only 1-3 logprobs
  few.add({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'f', arguments: JSON.stringify({ q: 'x'.repeat(100) }) } }] }, logprobs: { content: [{ token: 'f', logprob: -0.1, top_logprobs: [] }] } }] });
  expect(few.missingLogprobs()).toBe(false); expect(few.uncheckable()).toBe(true);
  const noTools = new TokenCounter(undefined, false);
  noTools.add({ choices: [{ delta: { content: 'hi', tool_calls: [{ index: 0, function: { name: 'f', arguments: 'y'.repeat(400) } }] } }] });
  expect(noTools.count()).toBe(1);
});
