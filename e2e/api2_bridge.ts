/**
 * api2's real completion handler (from the kitani-api2 checkout in API2_DIR) sending a customer request to
 * the real gateway as its subnet deployment: streaming and JSON responses are normalised by api2, billed
 * from the gateway's usage, and a 429 from the gateway falls back to managed capacity.
 *   API2_DIR=/path/to/kitani-api2 GATEWAY=http://127.0.0.1:8190 INTERNAL_KEY=... MODEL=... bun e2e/api2_bridge.ts
 */
const dir = process.env.API2_DIR!, gateway = process.env.GATEWAY!, key = process.env.INTERNAL_KEY!, model = process.env.MODEL!;
const { complete } = await import(dir + '/src/completions.ts');
const { subnetDeployment } = await import(dir + '/src/subnet.ts');
let failures = 0;
const check = (ok: boolean, what: string, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? ': ' + detail : ''}`); if (!ok) failures++; };

const subnet = { id: subnetDeployment(model), model, upstreamModel: model, provider: 'astra-ai', region: 'unknown', zdr: false,
  key, url: gateway + '/internal/v1/chat/completions' };
const managed = { id: 'managed', model, upstreamModel: 'managed-model', provider: 'astra-ai', region: 'us', zdr: true, key: '', url: 'http://managed.invalid' };
function store(deployment: any = subnet) {
  const s: any = { settled: [] as any[], failed: [] as string[], n: 0 };
  s.authenticate = async () => ({ id: 'key', userId: 'user' });
  s.reserve = async () => ({ id: `job_bridge_${Date.now()}_${++s.n}`, deployment });
  s.settle = async (id: string, usage: unknown) => { s.settled.push({ id, usage }); };
  s.fail = async (id: string) => { s.failed.push(id); };
  s.fallback = async (_a: unknown, _p: unknown, _sig: unknown, failed: any, job: string) => {
    await s.fail(job); return { id: 'job_managed', deployment: managed };
  };
  return s;
}
const req = () => new Request('http://api.kitani.ai/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer sk-customer' } });
const managedFetch = (inner: typeof fetch) => (async (url: any, init: any) => String(url).startsWith('http://managed.invalid')
  ? new Response('data: {"model":"managed-model","choices":[{"index":0,"delta":{"content":"managed"},"finish_reason":"stop"}]}\n\ndata: {"model":"managed-model","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
  : inner(url, init)) as typeof fetch;

// 1. JSON response through api2.
{
  const s = store();
  const r = await complete(req(), { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 }, s, fetch);
  const body: any = await r.json();
  check(r.status === 200 && body.object === 'chat.completion' && body.model === model, 'api2 JSON completion via the subnet', JSON.stringify(body.usage));
  check(s.settled.length === 1 && s.settled[0].usage.completion_tokens > 0, 'api2 settled the job from the gateway usage', JSON.stringify(s.settled[0]?.usage));
  check(r.headers.get('x-kitani-provider') === 'astra-ai', 'customer sees the same provider header as managed capacity');
}
// 2. Streaming through api2, usage only when the customer asked.
{
  const s = store();
  const r = await complete(req(), { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: true }, s, fetch);
  const text = await r.text();
  check(r.status === 200 && text.trim().endsWith('data: [DONE]'), 'api2 streaming completion via the subnet');
  check(!text.includes('"usage"'), 'no usage chunk for a customer who did not ask for one');
  check(s.settled.length === 1, 'streamed job settled once', JSON.stringify(s.settled[0]?.usage));
  const s2 = store();
  const t2 = await (await complete(req(), { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: true, stream_options: { include_usage: true } }, s2, fetch)).text();
  check(t2.includes('"usage"'), 'usage chunk for a customer who asked for one');
  check(!text.includes('logprobs') && !text.includes('kitani-subnet'), 'no gateway internals (logprobs, ids) leak to the customer');
}
// 3. Gateway 429 (no miner serves it): api2 falls back to managed capacity, the subnet job is released.
{
  const s = store({ ...subnet, model: 'z-ai/not-on-subnet', upstreamModel: 'z-ai/not-on-subnet' });
  const r = await complete(req(), { model: 'z-ai/not-on-subnet', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: true }, s, managedFetch(fetch));
  const text = await r.text();
  check(r.status === 200 && text.includes('managed'), 'gateway 429 -> api2 served it on managed capacity');
  check(s.failed.length === 1 && s.settled.length === 1 && s.settled[0].id === 'job_managed', 'subnet job released, only the managed job billed');
}
// 4. Gateway unreachable: same fallback.
{
  const s = store();
  const saved = subnet.url; subnet.url = 'http://127.0.0.1:9/internal/v1/chat/completions';
  const r = await complete(req(), { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: true }, s, managedFetch(fetch));
  subnet.url = saved;
  check(r.status === 200 && (await r.text()).includes('managed'), 'gateway unreachable -> api2 served it on managed capacity');
}
// 5. Wrong internal key never reaches a miner, and is not a fallback: it is our misconfiguration.
{
  const r = await fetch(gateway + '/internal/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer wrong', 'x-kitani-job-id': 'x' }, body: '{}' });
  check(r.status === 401, 'wrong internal key refused');
}
if (failures) { console.log(`${failures} bridge checks failed`); process.exit(1); }
