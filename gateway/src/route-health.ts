/** Recent settled dispatch attempts by miner/model. Only timestamps and outcomes are retained. */
export class RouteHealth {
  private pairs = new Map<string, {at: number; timeout: boolean}[]>();
  constructor(private now = Date.now) {}

  record(key: string, timeout: boolean) {
    const now = this.now();
    const samples = this.pairs.get(key) ?? [];
    samples.push({at: now, timeout});
    if (samples.length > 32) samples.shift();
    this.pairs.delete(key);
    this.pairs.set(key, samples);
    if (this.pairs.size > 4096) this.pairs.delete(this.pairs.keys().next().value!);
  }

  summary(key: string) {
    const recent = (this.pairs.get(key) ?? []).filter(s => this.now() - s.at < 300_000);
    const timeouts = recent.filter(s => s.timeout).length;
    const rate = recent.length ? timeouts / recent.length : null;
    return { attempts: recent.length, timeouts, timeout_rate: rate,
      deprioritized: recent.length >= 5 && timeouts >= 3 && rate! >= 0.5 };
  }
}

export function generatedDelta(chunk: any): boolean {
  const delta = chunk?.choices?.[0]?.delta;
  return [delta?.content, delta?.reasoning, delta?.reasoning_content].some(s => typeof s === 'string' && s.length > 0)
    || (Array.isArray(delta?.tool_calls) && delta.tool_calls.some((t: any) => t?.function?.name || t?.function?.arguments));
}
