import type { SQL } from 'bun';

// Only the hub can signal a pre-dispatch hold. Exceptions, disconnects and
// miner responses (including errors) never reopen an attempted slot.
type Probe = (key:string) => Promise<'held' | 'recorded' | void>;

// Use wall-clock slots so restarting the gateway never restarts a five-minute wait.
// A new process reconciles the current slot against actual checks (including failures).
export class LivenessSchedule {
  private start = -1;
  private reservedUntil = new Map<string,number>();
  private due = new Map<string,number>();
  private deferred = new Set<string>();
  private running = false;
  constructor(private interval:number, private now=Date.now, private random=Math.random) {}

  private async dispatch(key:string, end:number, probe:Probe) {
    // Reserve synchronously, including across a slot boundary while the response is pending.
    this.reservedUntil.set(key,Infinity);
    let until=end;
    try {
      const outcome=await probe(key);
      const now=this.now();
      if (outcome==='held' && now<end) {
        // No request was sent. Recheck the gateway hold with jitter, only in this slot.
        until=0;
        this.deferred.add(key);
        this.due.set(key,now+this.random()*Math.min(5000,(end-now)/2));
      } else if (outcome==='recorded') {
        // Checks are timestamped at completion. Don't send another probe in
        // the same recording slot if a late response crossed the boundary.
        until=Math.max(end,(Math.floor(now/this.interval)+1)*this.interval);
      }
    } finally {
      if (until>this.start) this.reservedUntil.set(key,until);
      else this.reservedUntil.delete(key);
    }
  }

  async tick(keys:()=>string[], recorded:(from:number,to:number)=>Promise<string[]>, probe:Probe) {
    if (this.running) return;
    this.running=true;
    try {
      const start=Math.floor(this.now()/this.interval)*this.interval, end=start+this.interval;
      if (this.start!==start) {
        // Only the first slot can contain dispatches from a previous process.
        const known=this.start===-1 ? await recorded(start,end) : [];
        if (this.now()>=end) return;
        for (const [key,until] of this.reservedUntil) if (until<=start) this.reservedUntil.delete(key);
        for (const key of known) this.reservedUntil.set(key,end);
        if (this.deferred.size) console.info(JSON.stringify({event:'liveness_deferred',slot:this.start,hotkeys:[...this.deferred]}));
        this.deferred.clear();
        this.due.clear();
        this.start=start;
      }
      for (const key of keys()) {
        if (this.reservedUntil.has(key)) continue;
        const now=this.now();
        if (now>=end) break;
        // Spread reconnects over the remaining time rather than sending a burst.
        const due=this.due.get(key) ?? now+this.random()*(end-now)/2;
        if (due>now) { this.due.set(key,due); continue; }
        void this.dispatch(key,end,probe).catch(console.error);
      }
    } finally { this.running=false; }
  }
}

export function scheduleLiveness(sql:SQL, seconds:number, epochMs:number, keys:()=>string[], probe:Probe) {
  const schedule=new LivenessSchedule(seconds*1000);
  const recorded=async(from:number,to:number)=>{
    const rows=await sql`SELECT DISTINCT hotkey FROM subnet_checks
      WHERE epoch BETWEEN ${Math.floor(from/epochMs)} AND ${Math.floor((to-1)/epochMs)}
      AND kind='liveness' AND created_at>=${new Date(from)} AND created_at<${new Date(to)}`;
    return rows.map((row:{hotkey:string})=>String(row.hotkey));
  };
  const tick=()=>schedule.tick(keys,recorded,probe).catch(()=>console.warn('liveness_schedule_reconcile_failed'));
  void tick();
  setInterval(tick,Math.min(1000,seconds*100)).unref();
}
