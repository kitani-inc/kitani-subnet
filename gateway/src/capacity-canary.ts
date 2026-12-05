// Observational only. The caller supplies synthetic traffic and gateway timestamps.
export interface ProbeSample {completed: boolean; tokens: number | null; first_content_ms: number | null; elapsed_ms: number; decode_ms_per_token?: number | null}

export async function compareCapacity(keys: string[], depth: number, ready: () => boolean,
  probe: (key: string) => Promise<ProbeSample>, overlapFirst: boolean, now = performance.now.bind(performance),
  targets?: {firstMs:number; perTokenMs:number}) {
  async function measure(group: string[]) {
    if (!ready()) return null;
    const start = now();
    const samples = await Promise.all(group.flatMap(hotkey => Array.from({length:depth}, async () =>
      ({ hotkey, ...await probe(hotkey) }))));
    const ms = now() - start;
    // Missing or failed samples invalidate the comparison. A failure is never a zero-speed GPU.
    const rate = ms > 0 && samples.every(s => s.completed && s.tokens !== null && s.tokens > 0)
      ? samples.reduce((n,s) => n + s.tokens!, 0) * 1000 / ms : null;
    const withinTargets = samples.filter(s => s.completed && s.first_content_ms !== null &&
      s.first_content_ms <= (targets?.firstMs ?? 0) && s.decode_ms_per_token != null &&
      s.decode_ms_per_token <= (targets?.perTokenMs ?? 0));
    const measured = samples.every(s => !s.completed || (s.tokens !== null && s.decode_ms_per_token != null));
    const goodput = targets && measured && ms > 0
      ? withinTargets.reduce((n,s)=>n+s.tokens!,0)*1000/ms : null;
    return { samples, elapsed_ms:ms, output_tokens_per_wall_second:rate, within_target_tokens_per_wall_second:goodput };
  }
  const groups = keys.map(k=>[k]);
  if (overlapFirst) groups.unshift(keys); else groups.push(keys);
  type Run = NonNullable<Awaited<ReturnType<typeof measure>>> & {phase:'solo'|'overlap'};
  const runs: Run[] = [];
  for (const group of groups) {
    const run = await measure(group);
    if (!run) return {status:'interrupted', streams_per_key:depth, runs, ratio:null, retained_rates:null};
    runs.push({phase:group === keys ? 'overlap' : 'solo', ...run});
  }
  const overlap = runs.find(r=>r.phase === 'overlap')!.output_tokens_per_wall_second;
  const solo = runs.filter(r=>r.phase === 'solo').map(r=>r.output_tokens_per_wall_second);
  const sum = solo.reduce<number>((n,x)=> n + (x ?? 0),0);
  const ratio = overlap !== null && sum > 0 && solo.every(x=>x !== null) ? overlap/sum : null;
  // Each endpoint gets its own finish time. A slow peer must not make the
  // faster peer look slow just because Promise.all waited for both.
  function keyRate(run: Run, key: string) {
    const samples = run.samples.filter(s => s.hotkey === key);
    const elapsed = Math.max(...samples.map(s => s.elapsed_ms));
    if (!(elapsed > 0) || !samples.length ||
        samples.some(s => !s.completed || !(s.tokens && s.tokens > 0))) return null;
    return samples.reduce((n, s) => n + s.tokens!, 0) / elapsed;
  }
  const joint = runs.find(r => r.phase === 'overlap')!;
  const retained = keys.map(key => {
    const single = runs.find(r => r.phase === 'solo' && r.samples[0]?.hotkey === key);
    const alone = single && keyRate(single, key);
    const together = keyRate(joint, key);
    return alone && together ? together / alone : null;
  });
  const retained_rates = ratio !== null && retained.every((r): r is number => r !== null && Number.isFinite(r))
    ? retained : null;
  return {retained_rates, status:ratio === null ? 'inconclusive' : 'measured', streams_per_key:depth, runs, ratio};
}
