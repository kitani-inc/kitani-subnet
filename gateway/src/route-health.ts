import {rejectionDetail, type Detail} from './rejection-audit';

export function dispatchRule(attempts:number) {
  return attempts < 5 ? 'No failure gate below 5 attempts' :
    attempts < 20 ? 'Below 50% required at 5–19 attempts' : 'At most 1% allowed at 20+ attempts';
}

/** Recent settled dispatch attempts by miner/model. Only timing and bounded outcome categories are retained. */
export class RetryEvidence {
  private rows: {hotkey:string; owner:string; ip:string; cause:string; undo:()=>void}[] = [];
  add(hotkey:string, owner:string|undefined, ip:string, message:string, undo:()=>void) {
    if (!owner || !ip || !/^miner_error:(UnicodeEncodeError|ValueError|OverflowError|RecursionError)$/.test(message)) return;
    this.rows.push({hotkey,owner,ip,cause:message,undo});
  }
  // One instance per customer request. No output, all retries exhausted,
  // same bounded input exception, three distinct registered owners and hosts.
  reconcile() {
    const rows=this.rows;
    this.rows=[];
    if (rows.length!==3 || new Set(rows.map(r=>r.cause)).size!==1 ||
        new Set(rows.map(r=>r.hotkey)).size!==3 || new Set(rows.map(r=>r.owner)).size!==3 ||
        new Set(rows.map(r=>r.ip)).size!==3) return false;
    for (const row of rows) row.undo();
    return true;
  }
}

export class RouteHealth {
  private hours = new Map<string,{hour:number;attempts:number;failed:number;timed:number;totalMs:number;reasons:Record<string,number>;rejections:Record<string,number>}[]>();
  failureReasons(key:string) {
    const cutoff=Math.floor(this.now()/3_600_000)-24;
    const result:Record<string,number>={};
    for(const bucket of this.hours.get(key)??[]) if(bucket.hour>cutoff)
      for(const [name,count] of Object.entries(bucket.reasons)) result[name]=(result[name]??0)+count;
    return result;
  }
  rejectionCounts(key:string) {
    const cutoff=Math.floor(this.now()/3_600_000)-24;
    const totals=new Map<string,number>();
    for(const bucket of this.hours.get(key)??[]) if(bucket.hour>cutoff)
      for(const [label,count] of Object.entries(bucket.rejections)) totals.set(label,(totals.get(label)??0)+count);
    return [...totals].map(([label,count])=>{
      const [reason,parameter]=label.split(':');
      return {reason,parameter,count};
    });
  }
  qualification(key:string) {
    const currentHour=Math.floor(this.now()/3_600_000);
    let attempts=0, failed=0, timed=0, totalMs=0;
    for(const bucket of this.hours.get(key)??[]) {
      if(bucket.hour<=currentHour-24)continue;
      attempts+=bucket.attempts; failed+=bucket.failed; timed+=bucket.timed; totalMs+=bucket.totalMs;
    }
    return {attempts, failed, failure_rate:attempts?failed/attempts:null, service_ms:timed>=5?totalMs/timed:null,deprioritized:attempts>=20 ? failed/attempts>.01 : attempts>=5 && failed*2>=attempts};
  }
  private pairs = new Map<string, {at: number; timeout: boolean; error: boolean; tps?: number; serviceMs?: number}[]>();
  constructor(private now = Date.now) {}

  record(key: string, timeout: boolean, error = false, tps?: number, ttft?: number, reason?: string, detail?: Detail, review?: (undo:()=>void)=>void) {
    const now = this.now();
    const hour=Math.floor(now/3_600_000), hours=this.hours.get(key)??[];
    let bucket=hours[hours.length-1];
    if(!bucket||bucket.hour!==hour){
      bucket={hour,attempts:0,failed:0,timed:0,totalMs:0,reasons:{},rejections:{}};hours.push(bucket);
      while(hours[0].hour<=hour-24)hours.shift();
    }
    bucket.attempts++;
    if(error||timeout) {
      bucket.failed++;
      const label=reason ? dispatchReason(new Error(reason)) : timeout ? 'miner_timeout' : 'miner_error';
      if(label==='upstream_400') {
        const safe=rejectionDetail(detail?.reason,detail?.parameter);
        const category=safe.reason+':'+safe.parameter;
        bucket.rejections[category]=(bucket.rejections[category]??0)+1;
      }
      bucket.reasons[label]=(bucket.reasons[label]??0)+1;
      // Keep immediate routing health intact even on a corroborated refusal.
      if (review && label==='miner_error') {
        const b=bucket;
        let counted=true;
        review(()=>{
          if (!counted) return;
          counted=false;
          b.attempts--; b.failed--;
          if (--b.reasons[label]===0) delete b.reasons[label];
        });
      }
    }
    if(!error&&!timeout&&tps&&tps>0&&ttft!==undefined&&Number.isFinite(ttft)){
      bucket.timed++;bucket.totalMs+=ttft+32000/tps;
    }
    this.hours.delete(key);this.hours.set(key,hours);
    if(this.hours.size>4096)this.hours.delete(this.hours.keys().next().value!);
    this.recent(key,now,timeout,error,tps,ttft);
  }

  // A gateway-enforced spot disconnect still disrupted service. Preserve
  // short-term routing health without adding a qualification attempt or fault.
  interrupted(key:string) {
    this.recent(key,this.now(),false,true);
  }

  private recent(key:string, now:number, timeout:boolean, error:boolean, tps?:number, ttft?:number) {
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


// No upstream message, customer identifier, prompt or generated text in diagnostics.
export function dispatchReason(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (/^miner_error:upstream_[45]\d\d$/.test(message)) return message.slice('miner_error:'.length);
  if (message.startsWith('miner_error:')) return 'miner_error';
  switch (message) {
    case 'bad_chunk': case 'stream_limit': case 'miner_timeout': case 'stream_deadline':
    case 'miner_disconnected': case 'empty_stream': case 'gateway_send': case 'gateway_stall':
      return message;
    default: return 'dispatch_unavailable';
  }
}

// A late timer means the gateway itself couldn't enforce its deadline on time.
export function deadlineReason(reason:'miner_timeout'|'stream_deadline', due:number, now:number) {
  return now - due >= 1000 ? 'gateway_stall' : reason;
}
