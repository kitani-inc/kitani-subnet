import type {SQL} from 'bun';
import {DS1214} from './deepseek1214';

export const DS_LAUNCH = {
  durationMs: 7 * 86_400_000,
  vestMs: 86_400_000,
  minRequests: 50,
  // A TP4 host at its advertised four streams. Same 1:1 ratio as DS_SPEC.
  primary: 2, reserve: 1, slots: 4, gpuUnits: 4,
} as const;

export function inLaunch(start: number | undefined, now: number) {
  return start !== undefined && start > 0 && now >= start && now < start + DS_LAUNCH.durationMs;
}

// Called inside roster refresh. Persist the first *conclusive* independent pass
// once. A reboot, a re-registration or pruning historical tests cannot renew it.
export async function launchStart(sql: SQL, now: number): Promise<number | undefined> {
  const [row] = await sql`SELECT started_at FROM subnet_model_launches WHERE model=${DS1214}`;
  if (row) return new Date(row.started_at).getTime();
  const [first] = await sql`INSERT INTO subnet_model_launches (model, started_at)
    SELECT model, tested_at FROM subnet_load_tests
    WHERE model=${DS1214} AND tested_at<=${new Date(now)} AND conclusive
      AND output_check='pass' AND proven>0 AND units>0
    ORDER BY tested_at,id LIMIT 1 ON CONFLICT DO NOTHING RETURNING started_at`;
  return first ? new Date(first.started_at).getTime() : undefined;
}

export function launchInfo(start: number | undefined, now: number) {
  const active = inLaunch(start,now);
  return {
    model: DS1214, phase: start === undefined ? 'awaiting_peer_test' : active ? 'active' : 'standard',
    starts_at: start ? new Date(start).toISOString() : null,
    ends_at: start ? new Date(start + DS_LAUNCH.durationMs).toISOString() : null,
    launch_primary: DS_LAUNCH.primary, launch_reserve: DS_LAUNCH.reserve, units_per_position: DS_LAUNCH.gpuUnits,
    launch_days: DS_LAUNCH.durationMs / 86_400_000, launch_requests: DS_LAUNCH.minRequests,
    launch_vesting_hours: DS_LAUNCH.vestMs / 3_600_000,
  };
}
