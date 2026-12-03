/**
 * Build a model fingerprint from a trusted reference deployment (one Kitani runs itself).
 *   bun src/fingerprint.ts --endpoint http://ref:8000 --model qwen/qwen3-8b --prompts prompts.json --out fingerprints/
 * Prompts stay private: miners must not learn which requests are probes.
 *
 * Another GPU class (its kernels give slightly different numbers) gets its own reference with the same
 * prompts: `--like fingerprints/<model>.json --hardware rtx5090` reuses that file's prompts and thresholds
 * and writes `<model>@rtx5090.json` next to it. Capture it on a machine Kitani controls, never a miner's.
 */
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sseEvents } from './lib/sse';
import { DEFAULT_THRESHOLDS, positionsFromChunks, type Fingerprint } from './verify';

export async function buildFingerprint(endpoint: string, model: string, prompts: string[], maxTokens = 16, apiKey = ''): Promise<Fingerprint> {
  const probes = [];
  for (const [i, prompt] of prompts.entries()) {
    const messages = [{ role: 'user', content: prompt }];
    const r = await fetch(endpoint.replace(/\/$/, '') + '/v1/chat/completions', { method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, messages, stream: true, temperature: 0, max_tokens: maxTokens, logprobs: true, top_logprobs: 5 }) });
    if (!r.ok || !r.body) throw new Error(`reference returned ${r.status}`);
    const chunks: unknown[] = [];
    for await (const data of sseEvents(r.body)) if (data !== '[DONE]') chunks.push(JSON.parse(data));
    const positions = positionsFromChunks(chunks);
    if (positions.length < 4 || positions.some(p => p.top.length < 2)) throw new Error(`reference gave no usable logprobs for prompt ${i}`);
    probes.push({ id: 'p' + i, messages, positions });
  }
  return { model, max_tokens: maxTokens, thresholds: DEFAULT_THRESHOLDS, probes };
}

if (import.meta.main) {
  const arg = (k: string, d?: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
  const like = arg('like') ? JSON.parse(readFileSync(arg('like')!, 'utf8')) as Fingerprint : null;
  const hardware = arg('hardware');
  if (like && !hardware) throw new Error('--like needs --hardware');
  const model = like?.model ?? arg('model')!, out = arg('out', 'fingerprints')!;
  const prompts: string[] = like ? like.probes.map(p => p.messages[p.messages.length - 1].content) : JSON.parse(readFileSync(arg('prompts')!, 'utf8'));
  const fp = await buildFingerprint(arg('endpoint')!, model, prompts, like?.max_tokens ?? Number(arg('max-tokens', '16')), process.env.REFERENCE_API_KEY ?? '');
  if (like) { fp.thresholds = like.thresholds; fp.hardware = hardware; }
  mkdirSync(out, { recursive: true });
  const file = join(out, model.replace(/[^a-z0-9.-]+/gi, '_') + (hardware ? '@' + hardware.replace(/[^a-z0-9.-]+/gi, '_') : '') + '.json');
  writeFileSync(file, JSON.stringify(fp));
  console.log(`wrote ${file}: ${fp.probes.length} probes, ${fp.probes.reduce((n, p) => n + p.positions.length, 0)} positions`);
}
