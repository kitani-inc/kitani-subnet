// Usage: docker logs <gateway> --since 24h 2>&1 | bun tools/compare-hotkeys.ts MODEL HOTKEY_A HOTKEY_B
import { createInterface } from 'node:readline';

const [model, first, second] = process.argv.slice(2);
if (!model || !first || !second || first === second || process.argv.length !== 5) {
  throw Error('Expected a model ID and two distinct hotkeys');
}
type Run = {phase:string; output_tokens_per_wall_second:number|null; samples:{hotkey:string}[]};
const samples = new Map<number, number[]>();
let incomplete = 0;
for await (const line of createInterface({input:process.stdin})) {
  if (!line.includes('"capacity_canary"')) continue;
  let event;
  try { event = JSON.parse(line.slice(line.indexOf('{'))); } catch { continue; }
  if (event.model !== model || event.event !== 'capacity_canary' || !Array.isArray(event.runs)) continue;
  const runs:Run[] = event.runs;
  const overlap = runs.find(r => r.phase === 'overlap');
  const keys = new Set(overlap?.samples?.map(s => s.hotkey));
  if (keys.size !== 2 || !keys.has(first) || !keys.has(second)) continue;
  const ratio = event.ratio, depth = event.streams_per_key;
  if (event.status !== 'measured' || !Number.isFinite(ratio) || ratio < 0 || !Number.isInteger(depth) || depth < 1) {
    incomplete++; continue;
  }
  const group = samples.get(depth) ?? [];
  group.push(ratio);
  samples.set(depth, group);
}
const byDepth = [...samples].sort(([a],[b])=>a-b).map(([streams_per_key, values]) => {
  values.sort((a,b)=>a-b);
  const n=values.length;
  return {streams_per_key, rounds:n, min:values[0], median:(values[(n-1)>>1]+values[n>>1])/2, max:values[n-1]};
});
console.log(JSON.stringify({model, measured_overlap_to_sum_of_solo:byDepth, incomplete_paired_rounds:incomplete,
  physical_gpu_identity:'unknown'}, null, 2));
