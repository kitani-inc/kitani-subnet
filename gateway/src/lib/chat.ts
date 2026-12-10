import { ApiError } from './errors';

export type JsonObject = Record<string, unknown>;
export const isObject = (x: unknown): x is JsonObject => typeof x === 'object' && x !== null && !Array.isArray(x);
export interface ChatRequest extends JsonObject { model: string; messages: JsonObject[]; stream?: boolean }

const ROLES = ['system', 'developer', 'user', 'assistant', 'tool'];

/**
 * Sampling ranges the miners' model server (vLLM) accepts. Out-of-range values are refused here with a 400, so a
 * malformed request never reaches a miner, is never retried elsewhere and never counts against a miner.
 * null means "use the default", as in the OpenAI API.
 */
const SAMPLING: Readonly<Record<string, {ok: (x: number) => boolean; range: string}>> = {
  temperature: {ok: x => x >= 0, range: 'a number of at least 0'},
  top_p: {ok: x => x > 0 && x <= 1, range: 'a number greater than 0 and at most 1'},
  min_p: {ok: x => x >= 0 && x <= 1, range: 'a number from 0 to 1'},
  presence_penalty: {ok: x => x >= -2 && x <= 2, range: 'a number from -2 to 2'},
  frequency_penalty: {ok: x => x >= -2 && x <= 2, range: 'a number from -2 to 2'},
  repetition_penalty: {ok: x => x > 0, range: 'a number greater than 0'},
  top_k: {ok: x => Number.isSafeInteger(x) && (x === -1 || x >= 0), range: '-1, 0 or a positive integer'},
};
export function validateSampling(v: JsonObject) {
  for (const [k, rule] of Object.entries(SAMPLING)) {
    const x = v[k];
    if (x === undefined || x === null) continue;
    if (typeof x !== 'number' || !Number.isFinite(x) || !rule.ok(x)) throw new ApiError(400, `${k} must be ${rule.range}.`);
  }
}

/** Shape checks on an OpenAI chat request. api.kitani.ai has already validated it; this guards the miner. */
export function validateChat(v: unknown): ChatRequest {
  if (!isObject(v)) throw new ApiError(422, 'Expected a JSON object.');
  if (typeof v.model !== 'string' || !v.model.trim()) throw new ApiError(422, 'model is required.');
  if (!Array.isArray(v.messages) || !v.messages.length) throw new ApiError(422, 'messages must contain at least one chat message.');
  v.messages.forEach((m, i) => {
    if (!isObject(m) || !ROLES.includes(String(m.role))) throw new ApiError(422, `messages[${i}] has an invalid role.`);
    const toolCalls = m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (m.content === undefined && !toolCalls) throw new ApiError(422, `messages[${i}] requires content or tool calls.`);
    if (m.content != null && typeof m.content !== 'string' && !Array.isArray(m.content)) throw new ApiError(422, `messages[${i}] has invalid content.`);
    if (m.role === 'tool' && (typeof m.tool_call_id !== 'string' || !m.tool_call_id)) throw new ApiError(422, `messages[${i}] requires tool_call_id.`);
  });
  if (v.stream !== undefined && typeof v.stream !== 'boolean') throw new ApiError(422, 'stream must be boolean.');
  for (const k of ['max_tokens', 'max_completion_tokens', 'n'])
    if (v[k] !== undefined && (!Number.isSafeInteger(v[k]) || Number(v[k]) < 1)) throw new ApiError(422, `${k} must be a positive integer.`);
  if (v.tools !== undefined && (!Array.isArray(v.tools) || !v.tools.every(t => isObject(t) && t.type === 'function' && isObject(t.function) && typeof t.function.name === 'string')))
    throw new ApiError(422, 'Invalid tool definitions.');
  validateSampling(v);
  return v as ChatRequest;
}
