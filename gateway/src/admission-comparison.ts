import { qwen38 } from './qwen38-drift';
import { agreement, MIN_SPOT_POSITIONS, seededThresholds, type Fingerprint, type Position } from './verify';

type Probes = Map<string,Position[]>;

// Compare successful synthetic admissions on the same fixed prompts. No
// customer requests, new probes, new reference seeds, votes or credits.
// Keep a bounded set in memory only, discarded on disconnect or replacement.
export class AdmissionComparison {
  private recent = new Map<string,Probes>();

  forget(key:string) { this.recent.delete(key); }

  observe(key:string, fp:Fingerprint, observed:Probes) {
    if (fp.model!==qwen38 || fp.max_tokens!==16 || !fp.probes.length || fp.probes.length>16) return;
    this.forget(key);
    const probes:Probes=new Map();
    for (const probe of fp.probes) {
      const run=observed.get(probe.id)?.slice(0,16);
      if (!run?.length || run.some(p=>p.token.length>128 || p.top.length!==5 ||
        p.top.some(t=>t.token.length>128 || !Number.isFinite(t.logprob)))) return;
      probes.set(probe.id,run);
    }
    const thresholds=seededThresholds(fp.thresholds);
    for (const [other,prior] of this.recent) {
      let compared=0, identical=0, lowOverlap=0, highDistance=0, disjointFirst=0;
      for (const [id,run] of probes) {
        const previous=prior.get(id);
        if (!previous) continue;
        const score=agreement(previous,run,thresholds);
        if (score.compared===1 && score.overlap===0) disjointFirst++;
        if (score.compared<MIN_SPOT_POSITIONS) continue;
        compared++;
        if (score.overlap<thresholds.overlap) lowOverlap++;
        if (score.distance>thresholds.distance) highDistance++;
        if (score.overlap===1 && score.distance===0 && previous.length===run.length &&
          run.every((p,i)=>p.token===previous[i].token)) identical++;
      }
      console.info(JSON.stringify({event:'qwen38_admission_comparison',key,other,compared,
        identical,lowOverlap,highDistance,disjointFirst}));
    }
    this.recent.set(key,probes);
    if (this.recent.size>16) this.recent.delete(this.recent.keys().next().value!);
  }
}
