import { expect, test } from 'bun:test';
import { Concurrency, RateLimiter } from '../src/limits';
import { Metrics } from '../src/metrics';
import { clientIp } from '../src/app';

test('rate limiter: burst, refill, per-key isolation, retry-after', () => {
  let t = 0; const r = new RateLimiter(60, 3, () => t);
  expect([r.take('a'), r.take('a'), r.take('a'), r.take('a')]).toEqual([true, true, true, false]);
  expect(r.take('b')).toBe(true);
  expect(r.retryAfter('a')).toBe(1);
  t = 1000; expect(r.take('a')).toBe(true); expect(r.take('a')).toBe(false);
  t = 60_000; expect([r.take('a'), r.take('a'), r.take('a'), r.take('a')]).toEqual([true, true, true, false]);
});
test('concurrency cap per key', () => {
  const c = new Concurrency(2);
  expect([c.acquire('k'), c.acquire('k'), c.acquire('k')]).toEqual([true, true, false]);
  c.release('k'); expect(c.acquire('k')).toBe(true);
  expect(c.acquire('other')).toBe(true);
});
test('metrics render counters, gauges and histograms in Prometheus format', () => {
  const m = new Metrics();
  m.inc('reqs', { status: '200' }); m.inc('reqs', { status: '200' }); m.inc('reqs', { status: '429' });
  m.gauge('miners', () => 3, { tier: 'open' });
  m.observe('lat', 0.2, { tier: 'private' }); m.observe('lat', 7, { tier: 'private' });
  const out = m.render();
  expect(out).toContain('reqs{status="200"} 2');
  expect(out).toContain('miners{tier="open"} 3');
  expect(out).toContain('lat_bucket{tier="private",le="0.25"} 1');
  expect(out).toContain('lat_bucket{tier="private",le="+Inf"} 2');
  expect(out).toContain('lat_sum{tier="private"} 7.2');
  m.inc('evil', { x: 'a"b\nc' }); expect(m.render()).toContain('evil{x="a_b_c"} 1');
});

test('client IP: peer address unless behind our proxy, then the hop the proxy added', () => {
  const r = (xff?: string) => new Request('http://x', { headers: xff ? { 'x-forwarded-for': xff } : {} });
  expect(clientIp(r('6.6.6.6'), '10.0.0.2', false)).toBe('10.0.0.2');          // spoofed header ignored
  expect(clientIp(r('6.6.6.6, 1.2.3.4'), '10.0.0.2', true)).toBe('1.2.3.4');   // client-supplied prefix ignored
  expect(clientIp(r(), '10.0.0.2', true)).toBe('10.0.0.2');
});
