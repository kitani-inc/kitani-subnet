/**
 * Calibrate token-spread thresholds for one model before admitting miners for it.
 *
 *   bun src/calibrate.ts --model qwen/qwen3.8-27b --prompts prompts.json \
 *     --reference http://ref-h100:8000 --same http://ref-b200:8000 --different http://quantised:8000
 *
 * `--same`: the same weights on other hardware (must pass). `--different`: a wrong or quantised model
 * (must fail). Prints the observed metrics and thresholds placed between the two with a margin; writes
 * the reference fingerprint with those thresholds when --out is given.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildFingerprint } from './fingerprint';
import { DEFAULT_THRESHOLDS, scoreFingerprint, type Fingerprint, type Score, type Thresholds } from './verify';

const observed = (fp: Fingerprint) => new Map(fp.probes.map(p => [p.id, p.positions]));

/** Thresholds between an honest run and a wrong-model run; null if they do not separate. */
export function recommend(same: Score, different: Score | null): Thresholds | null {
  const t = {
    top1: Math.min(DEFAULT_THRESHOLDS.top1, +(same.top1 - 0.05).toFixed(3)),
    overlap: Math.min(DEFAULT_THRESHOLDS.overlap, +(same.overlap - 0.1).toFixed(3)),
    distance: Math.max(DEFAULT_THRESHOLDS.distance, +(same.distance * 1.5 + 0.05).toFixed(3)),
  };
  if (different && different.top1 >= t.top1 && different.overlap >= t.overlap && different.distance <= t.distance) return null;
  return t;
}

if (import.meta.main) {
  const arg = (k: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : undefined; };
  const model = arg('model')!, prompts = JSON.parse(readFileSync(arg('prompts')!, 'utf8')), n = Number(arg('max-tokens') ?? 16);
  const ref = await buildFingerprint(arg('reference')!, model, prompts, n);
  const same = scoreFingerprint(ref, observed(await buildFingerprint(arg('same')!, model, prompts, n)));
  const different = arg('different') ? scoreFingerprint(ref, observed(await buildFingerprint(arg('different')!, model, prompts, n))) : null;
  const t = recommend(same, different);
  console.log(JSON.stringify({ same, different, recommended: t }, null, 2));
  if (!t) { console.error('honest and wrong-model runs do not separate: add prompts or raise max-tokens'); process.exit(1); }
  if (arg('out')) {
    mkdirSync(arg('out')!, { recursive: true });
    const file = join(arg('out')!, model.replace(/[^a-z0-9.-]+/gi, '_') + '.json');
    writeFileSync(file, JSON.stringify({ ...ref, thresholds: t })); console.log('wrote', file);
  }
}
