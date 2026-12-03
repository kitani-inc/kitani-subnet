import { expect, test } from 'bun:test';
import { recommend } from '../src/calibrate';
import { scoreFingerprint } from '../src/verify';
import { makeFingerprint, toyGenerate, PROMPTS } from './fake-miner';

const fp = makeFingerprint('m', 'real', 16);
const run = (seed: string, noise = 0) => new Map(fp.probes.map((p, i) => [p.id, toyGenerate(seed, PROMPTS[i], 16, noise)]));

test('thresholds sit between other-hardware noise and a wrong model', () => {
  const same = scoreFingerprint(fp, run('real', 0.4)), wrong = scoreFingerprint(fp, run('cheap'));
  const t = recommend(same, wrong)!;
  expect(t).not.toBeNull();
  expect(scoreFingerprint({ ...fp, thresholds: t }, run('real', 0.4)).pass).toBe(true);
  expect(scoreFingerprint({ ...fp, thresholds: t }, run('cheap')).pass).toBe(false);
});
test('refuses when honest and wrong runs cannot be told apart', () => {
  const same = scoreFingerprint(fp, run('real'));
  expect(recommend(same, same)).toBeNull();
});
