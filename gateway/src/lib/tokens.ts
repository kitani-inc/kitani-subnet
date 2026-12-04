import { isObject, type ChatRequest } from './chat';

/** Rough token count: ~4 UTF-8 bytes per token. */
export const estimateTokens = (s: string) => Math.ceil(Buffer.byteLength(s, 'utf8') / 4);

export function estimatePrompt(body: ChatRequest) {
  const parts: JsonLike = {};
  for (const k of ['messages', 'tools', 'tool_choice', 'response_format']) if (body[k] !== undefined) parts[k] = body[k];
  return estimateTokens(JSON.stringify(parts));
}
type JsonLike = Record<string, unknown>;

/**
 * Billing band for a prompt, from the model's own tokenizer. `floor`: tokens of the text the customer sent
 * (message text, tool calls, tool and response-format definitions). `ceiling`: the floor plus the most a
 * chat template can add (role markers per message, tool instructions). A miner's exact count (vLLM's
 * usage.prompt_tokens) is billed when it falls inside; outside, it is clamped, so a miner cannot inflate it.
 */
export function promptBand(body: ChatRequest, tk: { count(text: string): number }) {
  let floor = 0, messages = 0;
  const text = (v: unknown): string => typeof v === 'string' ? v
    : Array.isArray(v) ? v.map(p => isObject(p) && typeof p.text === 'string' ? p.text : '').join('') : '';
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (!isObject(m)) continue;
    messages++;
    floor += tk.count(text(m.content));
    for (const k of ['reasoning_content', 'reasoning']) if (typeof m[k] === 'string') floor += tk.count(m[k] as string);
    if (Array.isArray(m.tool_calls)) floor += tk.count(JSON.stringify(m.tool_calls));
  }
  const defs = ['tools', 'response_format'].filter(k => body[k] !== undefined).map(k => JSON.stringify(body[k])).join('');
  const defTokens = defs ? tk.count(defs) : 0;
  floor += Math.floor(defTokens * 0.5);              // a template may reformat definitions more compactly
  const ceiling = floor + Math.ceil(defTokens * 0.75) + 12 * messages + (defs ? 1024 : 0) + 256;
  return { floor, ceiling };
}

/** Accumulates the text a model produced (content, reasoning, refusals, tool calls) across chunks. */
export class OutputCounter {
  private text = '';
  /** Text outside tool calls: vLLM <0.31 drops the logprobs of tool-call tokens its parser holds back. */
  private plain = '';
  /** Tool calls seen (their JSON wrapper is not in the delivered text). */
  toolCalls = 0;
  private take(v: unknown) {
    if (typeof v === 'string') this.text += v;
    else if (Array.isArray(v)) for (const p of v) if (isObject(p) && typeof p.text === 'string') this.text += p.text;
  }
  add(choices: unknown) {
    if (!Array.isArray(choices)) return;
    for (const c of choices) {
      if (!isObject(c)) continue;
      const e = c.delta ?? c.message;
      if (!isObject(e)) { const before = this.text.length; this.take(c.text); this.plain += this.text.slice(before); continue; }
      for (const f of ['content', 'reasoning_content', 'reasoning', 'refusal']) { const before = this.text.length; this.take(e[f]); this.plain += this.text.slice(before); }
      const calls = [...(Array.isArray(e.tool_calls) ? e.tool_calls : []), ...(isObject(e.function_call) ? [{ function: e.function_call }] : [])];
      for (const call of calls) if (isObject(call) && isObject(call.function)) {
        if (typeof call.function.name === 'string' && call.function.name) this.toolCalls++;
        this.take(call.function.name); this.take(call.function.arguments);
      }
    }
  }
  delivered() { return this.text; }
  deliveredOutsideToolCalls() { return this.plain; }
  count() { return estimateTokens(this.text); }
}
