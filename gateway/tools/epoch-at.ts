/**
 * Gateway epoch for a moment in time, and the v2 publication deadline for that epoch.
 *   bun tools/epoch-at.ts 2026-12-11T12:00:00-05:00 [epochBlocks=360]
 * Epochs are wall clock: epochBlocks x 12 s (the subnet tempo), as in src/scoring.ts epochOf.
 */
import { epochAt } from '../src/emissions-v2';

const at = process.argv[2] ?? new Date().toISOString();
const blocks = Number(process.argv[3] ?? process.env.KITANI_SUBNET_EPOCH_BLOCKS ?? 360);
const ms = blocks * 12_000, epoch = epochAt(at, blocks);
const et = (t: number) => new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET';
console.log(JSON.stringify({ at, epoch_blocks: blocks, epoch, starts: et(epoch * ms), ends: et((epoch + 1) * ms),
  publish_by: et(epoch * ms - 86_400_000), next_epoch_starts: et((epoch + 1) * ms) }, null, 2));
