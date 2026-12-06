import type { SQL } from 'bun';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { GpuRoundReport } from './gpu-work-pilot';
import type { EpochResult } from './scoring';

export interface GpuEpochComparison {
  source: 'signed_gateway_epoch_weights'; netuid: number; epoch: number; scoring: 'legacy' | 'work_v2' | 'capacity_v3' | 'unspecified';
  epoch_model_scope: 'all_models'; normalization: 'same_tested_hotkeys'; unit: 'fraction';
  epoch_recipients: number; tested_hotkeys: number; tested_positive_recipients: number;
  tested_fraction_of_subnet_epoch_weight: number;
  samples: {hotkey: string; subnet_epoch_weight: number; tested_cohort_epoch_weight: number; shadow_minus_tested_cohort_epoch_weight: number}[];
}

const MAX_PAYLOAD_BYTES = 1024 * 1024;
interface ClosedRow { epoch: bigint | number; payload: string | null; signature: string }

function comparison(round: GpuRoundReport, row: ClosedRow, publicKey: KeyObject, netuid: number): GpuEpochComparison | undefined {
  if (!row.payload || !/^[0-9a-f]{128}$/.test(row.signature) ||
      !verify(null, Buffer.from(row.payload), publicKey, Buffer.from(row.signature, 'hex'))) return;
  const doc = JSON.parse(row.payload) as EpochResult;
  if (doc.protocol !== 'kitani-subnet/v1/epoch' || doc.netuid !== netuid || !Number.isSafeInteger(doc.epoch) ||
      doc.epoch !== Number(row.epoch) || !Array.isArray(doc.weights) || !doc.stats || typeof doc.stats !== 'object' ||
      Array.isArray(doc.stats) || (doc.scoring !== undefined && doc.scoring !== 'legacy' && doc.scoring !== 'work_v2' && doc.scoring !== 'capacity_v3')) return;
  const weights = new Map<string, number>();
  let network = 0, recipients = 0;
  for (const w of doc.weights) {
    if (!w || typeof w.hotkey !== 'string' || weights.has(w.hotkey) ||
        !Number.isFinite(w.weight) || w.weight < 0 || w.weight > 1) return;
    weights.set(w.hotkey, w.weight);
    network += w.weight;
    if (w.weight > 0) recipients++;
  }
  if (Math.abs(network - 1) > 1e-6) return;

  // Scoring omits zero-weight hotkeys from weights. Stats prove the key was observed
  // in that epoch. A missing historical miner makes the comparison unavailable.
  let mass = 0, positive = 0;
  for (const s of round.samples) {
    if (!Object.hasOwn(doc.stats, s.hotkey) || s.capacity_only_shadow_weight === null) return;
    const w = weights.get(s.hotkey) ?? 0;
    mass += w;
    if (w > 0) positive++;
  }
  if (mass <= 0) return;
  return { source: 'signed_gateway_epoch_weights', netuid, epoch: doc.epoch, scoring: doc.scoring ?? 'unspecified',
    epoch_model_scope: 'all_models', normalization: 'same_tested_hotkeys', unit: 'fraction',
    epoch_recipients: recipients, tested_hotkeys: round.samples.length, tested_positive_recipients: positive,
    tested_fraction_of_subnet_epoch_weight: mass,
    samples: round.samples.map(s => {
      const weight = weights.get(s.hotkey) ?? 0;
      return { hotkey: s.hotkey, subnet_epoch_weight: weight, tested_cohort_epoch_weight: weight / mass,
        shadow_minus_tested_cohort_epoch_weight: s.capacity_only_shadow_weight! - weight / mass };
    }) };
}

/** Read one immutable row for a completed round. This path never closes or signs an epoch. */
export function gpuShadowReporter(sql: SQL, netuid: number, publicHex: string, currentEpoch: () => number,
  write: (r: GpuRoundReport) => void = r => console.info(JSON.stringify(r))) {
  const publicKey = createPublicKey({ format: 'der', type: 'spki',
    key: Buffer.from('302a300506032b6570032100' + publicHex, 'hex') });
  let reading = false;
  return async (round: GpuRoundReport): Promise<void> => {
    if (round.status !== 'measured' || !round.capacity_only_shadow || reading) { write(round); return; }
    reading = true;
    let baseline: GpuEpochComparison | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const query = sql`SELECT epoch, CASE WHEN octet_length(payload) <= ${MAX_PAYLOAD_BYTES} THEN payload END AS payload,
        signature FROM subnet_epochs WHERE epoch < ${currentEpoch()} ORDER BY epoch DESC LIMIT 1`;
      const rows = await Promise.race([query, new Promise<null>(resolve => {
        timer = setTimeout(() => { query.cancel(); resolve(null); }, 2000);
      })]);
      if (rows?.length) baseline = comparison(round, rows[0] as ClosedRow, publicKey, netuid);
    } catch { /* The round's own capacity observation survives a missing or invalid baseline. */ }
    finally { clearTimeout(timer); reading = false; }
    write(baseline ? { ...round, signed_epoch_comparison: baseline } : round);
  };
}
