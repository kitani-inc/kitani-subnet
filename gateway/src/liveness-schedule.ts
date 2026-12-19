import type { SQL } from 'bun';

// Use wall-clock slots so restarting the gateway never restarts a five-minute wait.
// A new process reconciles the current slot against actual checks (including failures).
export class LivenessSchedule {
  private start = -1;
  private attempted = new Set<string>();
  private due = new Map<string,number>();
  private running = false;
  constructor(private interval:number, private now=Date.now, private random=Math.random) {}

  async tick(keys:()=>string[], recorded:(from:number,to:number)=>Promise<string[]>, probe:(key:string)=>Promise<void>) {
    if (this.running) return;
    this.running=true;
    try {
      const start=Math.floor(this.now()/this.interval)*this.interval, end=start+this.interval;
      if (this.start!==start) {
        // Only the first slot can contain dispatches from a previous process.
        const known=this.start===-1 ? await recorded(start,end) : [];
        if (this.now()>=end) return;
        this.attempted=new Set(known);
        this.due.clear();
        this.start=start;
      }
      const now=this.now();
      for (const key of keys()) {
        if (this.attempted.has(key)) continue;
        // Spread reconnects over the remaining time rather than sending a burst.
        const due=this.due.get(key) ?? now+this.random()*(end-now)/2;
        if (due>now) { this.due.set(key,due); continue; }
        this.attempted.add(key);
        void probe(key).catch(console.error);
      }
    } finally { this.running=false; }
  }
}

export function scheduleLiveness(sql:SQL, seconds:number, epochMs:number, keys:()=>string[], probe:(key:string)=>Promise<void>) {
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
