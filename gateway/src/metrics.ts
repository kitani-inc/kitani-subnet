/** Minimal Prometheus text exposition. */
type Labels = Record<string, string>;
const key = (name: string, l: Labels) => name + (Object.keys(l).length ? '{' + Object.entries(l).sort().map(([k, v]) => `${k}="${v.replace(/["\\\n]/g, '_')}"`).join(',') + '}' : '');

export class Metrics {
  private counters = new Map<string, number>();
  private gauges = new Map<string, () => number>();
  private hist = new Map<string, number[]>();
  private help = new Map<string, string>();
  static readonly BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120];

  inc(name: string, labels: Labels = {}, by = 1) { const k = key(name, labels); this.counters.set(k, (this.counters.get(k) ?? 0) + by); }
  gauge(name: string, fn: () => number, labels: Labels = {}) { this.gauges.set(key(name, labels), fn); }
  observe(name: string, seconds: number, labels: Labels = {}) {
    const k = key(name, labels); let h = this.hist.get(k);
    if (!h) { h = new Array(Metrics.BUCKETS.length + 2).fill(0); this.hist.set(k, h); }
    Metrics.BUCKETS.forEach((b, i) => { if (seconds <= b) h![i]++; });
    h[Metrics.BUCKETS.length]++; h[Metrics.BUCKETS.length + 1] += seconds;
  }
  describe(name: string, text: string) { this.help.set(name, text); }

  render() {
    const lines: string[] = [];
    for (const [n, t] of this.help) lines.push(`# HELP ${n} ${t}`);
    for (const [k, v] of this.counters) lines.push(`${k} ${v}`);
    for (const [k, fn] of this.gauges) { try { lines.push(`${k} ${fn()}`); } catch {} }
    for (const [k, h] of this.hist) {
      const brace = k.indexOf('{'), name = brace < 0 ? k : k.slice(0, brace), labels = brace < 0 ? '' : k.slice(brace + 1, -1);
      const lab = (extra: string) => `{${[labels, extra].filter(Boolean).join(',')}}`;
      Metrics.BUCKETS.forEach((b, i) => lines.push(`${name}_bucket${lab(`le="${b}"`)} ${h[i]}`));
      lines.push(`${name}_bucket${lab('le="+Inf"')} ${h[Metrics.BUCKETS.length]}`);
      lines.push(`${name}_count${labels ? `{${labels}}` : ''} ${h[Metrics.BUCKETS.length]}`);
      lines.push(`${name}_sum${labels ? `{${labels}}` : ''} ${h[Metrics.BUCKETS.length + 1]}`);
    }
    return lines.join('\n') + '\n';
  }
}
