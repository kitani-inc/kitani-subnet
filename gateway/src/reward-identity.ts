type Probe = {hotkey: string; kind: string; ok: boolean; capacity_identity_eligible?: boolean | null};
export type IdentitySamples = ReadonlyMap<string, {eligible: number; total: number}>;

/** Share of successful liveness samples allowed to earn non-request rewards.
 * The DB stamps post-cutover samples at ingestion. Earlier NULL samples retain credit. */
export function capacityIdentitySamples(checks: readonly Probe[], requireExplicitApproval = false): IdentitySamples {
  const samples = new Map<string, {eligible: number; total: number}>();
  for (const check of checks) {
    if (check.kind !== 'liveness' || !check.ok) continue;
    const counts = samples.get(check.hotkey) ?? {eligible: 0, total: 0};
    counts.total++;
    if (requireExplicitApproval ? check.capacity_identity_eligible === true : check.capacity_identity_eligible !== false) counts.eligible++;
    samples.set(check.hotkey, counts);
  }
  return samples;
}
