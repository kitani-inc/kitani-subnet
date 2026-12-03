/** Token buckets keyed by API key or IP. In-memory per gateway instance. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private perMinute: number, private burst = perMinute, private now = () => Date.now()) {}
  take(key: string): boolean {
    const t = this.now(), b = this.buckets.get(key) ?? { tokens: this.burst, at: t };
    b.tokens = Math.min(this.burst, b.tokens + (t - b.at) * this.perMinute / 60_000); b.at = t;
    if (this.buckets.size > 100_000) this.sweep(t);
    if (b.tokens < 1) { this.buckets.set(key, b); return false; }
    b.tokens -= 1; this.buckets.set(key, b); return true;
  }
  /** Seconds until one token is available. */
  retryAfter(key: string) {
    const b = this.buckets.get(key); if (!b) return 0;
    return Math.max(0, Math.ceil((1 - b.tokens) * 60 / this.perMinute));
  }
  private sweep(t: number) { for (const [k, b] of this.buckets) if (t - b.at > 600_000) this.buckets.delete(k); }
}

/** Concurrent-stream cap per API key. */
export class Concurrency {
  private active = new Map<string, number>();
  constructor(private max: number) {}
  acquire(key: string) { const n = this.active.get(key) ?? 0; if (n >= this.max) return false; this.active.set(key, n + 1); return true; }
  release(key: string) { const n = (this.active.get(key) ?? 1) - 1; if (n <= 0) this.active.delete(key); else this.active.set(key, n); }
}
