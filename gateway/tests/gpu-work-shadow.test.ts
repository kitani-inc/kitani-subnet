import { afterAll, beforeEach, expect, test } from 'bun:test';
import { sign } from 'node:crypto';
import type { SQL } from 'bun';
import { GPU_WORK_BATCH, GPU_WORK_MAX_PRODUCTS, type GpuWorkResult } from '../src/gpu-work';
import { summarizeGpuWork, type GpuRoundReport } from '../src/gpu-work-pilot';
import { gpuShadowReporter } from '../src/gpu-work-shadow';
import { Epochs, signingKey } from '../src/scoring';
import { initializeTestDatabase, testDatabase } from './db';

const sql = testDatabase(), netuid = 132;
const start = Date.UTC(2026, 11, 2);
let now = start;
const epochs = (workBased = true) => new Epochs(sql, '12'.repeat(32), netuid, 360, 'OWNER',
  () => now, workBased ? 0 : Infinity);
beforeEach(async () => { now = start; await initializeTestDatabase(sql); });
afterAll(() => sql.close());

type Participant = [hotkey: string, products: number, status?: GpuWorkResult['status']];
function round(participants: Participant[], stopReason?: string): GpuRoundReport {
  const summary = summarizeGpuWork(participants.map(([hotkey, products, status]) => ({
    hotkey, result: { nonce: 'a'.repeat(64), products, status: status ?? 'verified', batch: GPU_WORK_BATCH, elapsedMs: 3000 },
  })), stopReason);
  return { event: 'gpu_work_round', target_version:'0.2.5', missing_native_capability:3, round: 'test', model: 'test/model', observed_at: new Date(now).toISOString(),
    components_per_product: GPU_WORK_BATCH, work_window_ms: 3000, eligible: 18, capable: 15, idle_capable: 12,
    tested: participants.length, status: summary.reason === 'completed' ? 'measured' : 'inconclusive', ...summary };
}

async function read(r: GpuRoundReport, source = epochs(), net = netuid) {
  let result!: GpuRoundReport;
  await gpuShadowReporter(sql, net, source.publicKey, () => source.current(), item => { result = item; })(r);
  return result;
}
async function closePaidEpoch(workBased = true) {
  const e = epochs(workBased), closed = e.current();
  for (const [hotkey, usd] of [['A', 30], ['B', 10], ['C', 60], ['Z', 0]] as const) {
    await e.recordCheck(hotkey, 'liveness', true);
    if (!usd) continue;
    await e.recordServed('job_' + hotkey, hotkey, 'paid/other-model');
    await sql`INSERT INTO jobs(id,status,charged_cost_usd) VALUES(${'job_' + hotkey}, 'completed', ${usd})`;
  }
  now += 360 * 12 * 1000;
  return { e, closed, stored: await e.close(closed) };
}

test('compares real settled work_v2 weights on precisely the measured cohort and preserves the signed epoch', async () => {
  const { e, closed, stored } = await closePaidEpoch();
  const r = await read(round([['A', 6], ['B', 12], ['Z', 6]]), e);
  expect(r.capacity_only_shadow).toEqual({ scope: 'tested_hotkeys_this_gateway_model_round', unit: 'fraction',
    denominator_verified_batches_per_s: 8 });
  expect(r.samples.map(s => s.capacity_only_shadow_weight)).toEqual([0.25, 0.5, 0.25]);
  const comparison = r.signed_epoch_comparison!;
  expect(comparison).toMatchObject({ source: 'signed_gateway_epoch_weights', normalization: 'same_tested_hotkeys', epoch: closed,
    netuid, scoring: 'work_v2', epoch_model_scope: 'all_models', epoch_recipients: 3, tested_hotkeys: 3, tested_positive_recipients: 2 });
  expect(comparison.tested_fraction_of_subnet_epoch_weight).toBeCloseTo(0.4, 12);
  expect(comparison.samples.map(s => s.hotkey)).toEqual(['A', 'B', 'Z']);
  for (const [i, expected] of [0.75, 0.25, 0].entries()) {
    expect(comparison.samples[i].tested_cohort_epoch_weight).toBeCloseTo(expected, 12);
    expect(comparison.samples[i].shadow_minus_tested_cohort_epoch_weight).toBeCloseTo(r.samples[i].capacity_only_shadow_weight! - expected, 12);
  }
  expect(await e.close(closed)).toEqual(stored);
  expect((await sql`SELECT COUNT(*)::int AS n FROM subnet_epochs`)[0].n).toBe(1);
  expect((await sql`SELECT COUNT(*)::int AS n FROM subnet_verifications`)[0].n).toBe(0);
});

test('legacy epochs compare against signed active weights even when preview weights differ', async () => {
  const { e, stored } = await closePaidEpoch(false);
  const p = JSON.parse(stored.payload);
  expect(p.weights).not.toEqual(p.preview_weights);
  const r = await read(round([['A', 5], ['Z', 5]]), e);
  const a = p.weights.find((w: {hotkey: string}) => w.hotkey === 'A').weight;
  const z = p.weights.find((w: {hotkey: string}) => w.hotkey === 'Z').weight;
  expect(r.signed_epoch_comparison!.scoring).toBe('legacy');
  expect(r.signed_epoch_comparison!.samples[1].tested_cohort_epoch_weight).toBeCloseTo(z / (z + a), 12);
});

test('missing snapshots, new miners, zero epoch coverage and unrelated networks omit the whole comparison', async () => {
  const r = round([['A', 5], ['Z', 5]]);
  expect((await read(r)).signed_epoch_comparison).toBeUndefined();
  expect((await sql`SELECT COUNT(*)::int AS n FROM subnet_epochs`)[0].n).toBe(0);
  const { e } = await closePaidEpoch();
  for (const report of [await read(round([['A', 5], ['NEW', 5]])), await read(round([['Z', 5]])), await read(r, e, 133)]) {
    expect(report.signed_epoch_comparison).toBeUndefined();
    expect(report.capacity_only_shadow).toBeDefined();
  }
  await sql`UPDATE subnet_epochs SET signature=${'00'.repeat(64)}`;
  expect((await read(r)).signed_epoch_comparison).toBeUndefined();
});

test('clipped, missing and interrupted proofs emit no weights or epoch reads', async () => {
  let reads = 0, emitted = 0;
  const noQuery = (() => { reads++; throw Error('unexpected database read'); }) as unknown as SQL;
  const reporter = gpuShadowReporter(noQuery, netuid, epochs().publicKey, () => 9, r => {
    emitted++;
    expect(r.capacity_only_shadow).toBeUndefined();
    expect(r.signed_epoch_comparison).toBeUndefined();
    expect(r.samples.every(s => s.capacity_only_shadow_weight === null)).toBe(true);
  });
  for (const r of [round([]), round([['A', 2], ['B', GPU_WORK_MAX_PRODUCTS]]),
    round([['A', 2], ['B', 0, 'unavailable']]), round([['A', 2]], 'serving_or_session_changed')]) await reporter(r);
  expect(reads).toBe(0);
  expect(emitted).toBe(4);
});

test('an oversized latest signed epoch omits the comparison without substituting an older baseline', async () => {
  const { e, closed, stored } = await closePaidEpoch();
  const r = round([['A', 5], ['B', 5]]);
  const payload = JSON.stringify({ ...JSON.parse(stored.payload), epoch: closed + 1, padding: 'x'.repeat(1024 * 1024) });
  const signature = sign(null, Buffer.from(payload), signingKey('12'.repeat(32)).key).toString('hex');
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${closed + 1},${payload},${signature})`;
  expect((await read(r, e)).signed_epoch_comparison?.epoch).toBe(closed);
  now += 360 * 12 * 1000;
  expect((await read(r, e)).signed_epoch_comparison).toBeUndefined();
});
