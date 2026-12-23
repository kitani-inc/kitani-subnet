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
  validateGeneration(v);
  // JSON permits lone surrogates, and large exponents can parse as Infinity.
  // Reject before the Python connector tries to encode a strict UTF-8 payload.
  const stack: unknown[] = [v];
  const invalid = /[\uD800-\uDFFF]/u;
  while (stack.length) {
    const item = stack.pop();
    if (typeof item === 'string' && invalid.test(item) || typeof item === 'number' && !Number.isFinite(item))
      throw new ApiError(400,'Request contains invalid Unicode or a non-finite number.');
    if (Array.isArray(item)) { for (const x of item) stack.push(x); }
    else if (isObject(item)) for (const k of Object.keys(item)) {
      if (invalid.test(k)) throw new ApiError(400,'Invalid Unicode in request key.');
      stack.push(item[k]);
    }
  }
  return v as ChatRequest;
}


// Match vLLM's default VLLM_MAX_STOP_STRINGS across the fleet. Truncating
// the list would change the caller's stopping conditions.
export class StopLimitError extends ApiError {
  constructor() { super(400, 'stop accepts at most 4 sequences.'); }
}

// Validate customer-controlled fields before picking a miner. Keep optional nulls
// and valid extension fields intact. Never echo prompts, schema or tool payloads.
function validateGeneration(v:JsonObject) {
  if (v.stop != null) {
    const stops=Array.isArray(v.stop)?v.stop:[v.stop];
    if (stops.length > 4) throw new StopLimitError();
    // A lone UTF-16 surrogate can survive JSON.parse but fail downstream UTF-8 encoding.
    if (stops.some(s=>typeof s!=='string'||!s.length||/[\uD800-\uDFFF]/u.test(s)))
      throw new ApiError(400,'stop must contain nonempty Unicode strings.');
  }
  if (v.seed!=null && !Number.isSafeInteger(v.seed)) throw new ApiError(400,'seed must be an integer.');
  if (v.logprobs!=null && typeof v.logprobs!=='boolean') throw new ApiError(400,'logprobs must be boolean.');
  if (v.top_logprobs!=null && (!Number.isSafeInteger(v.top_logprobs) || Number(v.top_logprobs)<0 || Number(v.top_logprobs)>20))
    throw new ApiError(400,'top_logprobs must be an integer from 0 to 20.');
  if (v.logit_bias!=null && (!isObject(v.logit_bias) || Object.entries(v.logit_bias).some(([id,bias])=>
    !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || typeof bias!=='number' || !Number.isFinite(bias))))
    throw new ApiError(400,'logit_bias requires numeric token IDs and finite numeric values.');
  if (v.parallel_tool_calls!=null && typeof v.parallel_tool_calls!=='boolean')
    throw new ApiError(400,'parallel_tool_calls must be boolean.');
  const tools=Array.isArray(v.tools)?v.tools:[];
  if (tools.some(t=>!t.function.name.trim() || (t.function.parameters!=null && !isObject(t.function.parameters))))
    throw new ApiError(400,'Invalid tools function name or parameters.');
  const choice=v.tool_choice;
  if (choice!=null && choice!=='none' && choice!=='auto') {
    if (choice==='required') {
      if (!tools.length) throw new ApiError(400,'tool_choice requires at least one tool.');
    } else {
      const name=isObject(choice) && choice.type==='function' && isObject(choice.function) && choice.function.name;
      if (!name || !tools.some(t=>t.function.name===name)) throw new ApiError(400,'tool_choice must reference a supplied function.');
    }
  }
  const format=v.response_format;
  if (format!=null && (!isObject(format) || typeof format.type!=='string' || !format.type.trim() ||
      (format.type==='json_schema' && (!isObject(format.json_schema) || !isObject(format.json_schema.schema)))))
    throw new ApiError(400,'Invalid response_format or JSON schema.');
}
