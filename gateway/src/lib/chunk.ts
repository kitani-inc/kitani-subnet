import { logprobEntries, type LogprobEntry } from '../verify';

/**
 * A miner's streamed chunk as the gateway accepts it. Miners are untrusted: every chunk is read once, here, into
 * this shape, and billing (TokenCounter), streaming delivery and non-streaming assembly all use only this. So a
 * miner is billed for exactly the fields a customer receives, in the form they receive them; anything else in a
 * chunk (other choices, `message`, `text`, non-string content, legacy function_call, tool calls nobody asked for,
 * malformed tool-call slots, junk logprob entries) is dropped before it can be counted or delivered.
 */
export const MAX_TOOL_CALLS = 64;
export interface ToolDelta { index: number; id?: string; type?: 'function'; function: { name?: string; arguments?: string } }
export interface MinerDelta { role?: 'assistant'; content?: string; reasoning?: string; reasoning_content?: string; refusal?: string; tool_calls?: ToolDelta[] }
export interface MinerChoice { delta: MinerDelta; finish_reason: string | null; logprobs: LogprobEntry[]; generated: boolean }

const plain = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const TEXT_FIELDS = ['content', 'reasoning', 'reasoning_content', 'refusal'] as const;
const FINISH = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'abort']);

function toolDelta(t: unknown): ToolDelta | undefined {
  if (!plain(t)) return undefined;
  const i = t.index ?? 0;
  if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= MAX_TOOL_CALLS) return undefined;
  const f = plain(t.function) ? t.function : {};
  const fn: ToolDelta['function'] = {};
  if (typeof f.name === 'string') fn.name = f.name;
  if (typeof f.arguments === 'string') fn.arguments = f.arguments;
  return { index: i, ...(typeof t.id === 'string' && t.id.length <= 256 ? { id: t.id } : {}), ...(t.type === 'function' ? { type: 'function' as const } : {}), function: fn };
}

/** Choice 0 of a miner chunk, validated; `tools`: whether the customer offered tools. Null when there is no choice. */
export function minerChoice(chunk: unknown, tools: boolean): MinerChoice | null {
  const c = plain(chunk) && Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
  if (!plain(c)) return null;
  const d = plain(c.delta) ? c.delta : {};
  const delta: MinerDelta = {};
  if (d.role === 'assistant') delta.role = 'assistant';
  for (const k of TEXT_FIELDS) if (typeof d[k] === 'string') delta[k] = d[k];
  if (tools && Array.isArray(d.tool_calls)) {
    const calls = d.tool_calls.slice(0, MAX_TOOL_CALLS).map(toolDelta).filter((t): t is ToolDelta => !!t);
    if (calls.length) delta.tool_calls = calls;
  }
  const generated = TEXT_FIELDS.some(k => !!delta[k]) || !!delta.tool_calls?.some(t => !!t.function.name || !!t.function.arguments);
  return { delta, finish_reason: typeof c.finish_reason === 'string' && FINISH.has(c.finish_reason) ? c.finish_reason : null,
    logprobs: logprobEntries(chunk), generated };
}
