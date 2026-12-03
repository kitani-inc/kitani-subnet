import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Tokenizer } from '@huggingface/tokenizers';

/** Counts tokens with a model's own tokenizer, so billing never depends on what a miner reports. */
export interface TokenCount { count(text: string): number }

/**
 * Loads `<dir>/<model id with / as _>.json` (the model's Hugging Face tokenizer.json) for each model.
 * The file name maps back to the model id the same way fingerprints are named.
 */
export function loadTokenizers(dir: string, models: Iterable<string>): Map<string, TokenCount> {
  const out = new Map<string, TokenCount>();
  if (!existsSync(dir)) return out;
  const files = new Set(readdirSync(dir));
  for (const model of models) {
    const file = model.replaceAll('/', '_') + '.json';
    if (!files.has(file)) continue;
    const tk = new Tokenizer(JSON.parse(readFileSync(join(dir, file), 'utf8')), {});
    out.set(model, { count: text => text ? tk.encode(text, { add_special_tokens: false }).ids.length : 0 });
  }
  return out;
}
