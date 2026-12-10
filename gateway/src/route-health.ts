/** Recent settled dispatch attempts by miner/model. Only timestamps and outcomes are retained. */
export class RouteHealth {
  private hours = new Map<string,{hour:number;attempts:number;failed:number;timed:number;totalMs:number}[]>();
  qualification(key:string) {
    const currentHour=Math.floor(this.now()/3_600_000);
    let attempts=0, failed=0, timed=0, totalMs=0;
    for(const bucket of this.hours.get(key)??[]) {
      if(bucket.hour<=currentHour-24)continue;
      attempts+=bucket.attempts; failed+=bucket.failed; timed+=bucket.timed; totalMs+=bucket.totalMs;
    }
    return {attempts, failed, failure_rate:attempts?failed/attempts:null, service_ms:timed>=5?totalMs/timed:null,deprioritized:attempts>=20&&failed/attempts>.01};
  }
  private pairs = new Map<string, {at: number; timeout: boolean; error: boolean; tps?: number; serviceMs?: number}[]>();
  constructor(private now = Date.now) {}

  record(key: string, timeout: boolean, error = false, tps?: number, ttft?: number) {
    const now = this.now();
    const hour=Math.floor(now/3_600_000), hours=this.hours.get(key)??[];
    let bucket=hours[hours.length-1];
    if(!bucket||bucket.hour!==hour){
      bucket={hour,attempts:0,failed:0,timed:0,totalMs:0};hours.push(bucket);
      while(hours[0].hour<=hour-24)hours.shift();
    }
    bucket.attempts++;
    if(error||timeout)bucket.failed++;
    if(!error&&!timeout&&tps&&tps>0&&ttft!==undefined&&Number.isFinite(ttft)){
      bucket.timed++;bucket.totalMs+=ttft+32000/tps;
    }
    this.hours.delete(key);this.hours.set(key,hours);
    if(this.hours.size>4096)this.hours.delete(this.hours.keys().next().value!);
    const samples = this.pairs.get(key) ?? [];
    samples.push({at: now, timeout, error, tps, serviceMs: tps && ttft !== undefined ? ttft + 32000 / tps : undefined});
    if (samples.length > 32) samples.shift();
    this.pairs.delete(key);
    this.pairs.set(key, samples);
    if (this.pairs.size > 4096) this.pairs.delete(this.pairs.keys().next().value!);
  }

  summary(key: string) {
    const recent = (this.pairs.get(key) ?? []).filter(s => this.now() - s.at < 300_000);
    const timeouts = recent.filter(s => s.timeout).length;
    const rate = recent.length ? timeouts / recent.length : null;
    const errors = recent.filter(s => s.error).length;
    const speeds = recent.flatMap(s => s.tps === undefined ? [] : [s.tps]);
    const costs = recent.flatMap(s => s.serviceMs === undefined ? [] : [s.serviceMs]);
    return { errors, decode_samples: speeds.length, median_decode_tps: median(speeds), service_ms: costs.length >= 5 ? median(costs) : null, attempts: recent.length, timeouts, timeout_rate: rate,
      deprioritized: recent.length >= 5 && (timeouts + errors) >= 3 && (timeouts + errors) / recent.length >= 0.5 };
  }
}

export function generatedDelta(chunk: any): boolean {
  const delta = chunk?.choices?.[0]?.delta;
  return [delta?.content, delta?.reasoning, delta?.reasoning_content].some(s => typeof s === 'string' && s.length > 0)
    || (Array.isArray(delta?.tool_calls) && delta.tool_calls.some((t: any) => t?.function?.name || t?.function?.arguments));
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  values.sort((a,b)=>a-b);
  const i = Math.floor(values.length / 2);
  return values.length % 2 ? values[i] : (values[i-1]+values[i])/2;
}

export function decodeRate(tokens: number, durationMs: number): number | undefined {
  if (!Number.isFinite(tokens) || tokens < 8 || !Number.isFinite(durationMs) || durationMs < 100) return;
  return 1000 * tokens / durationMs;
}
