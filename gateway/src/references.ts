import type { SQL } from 'bun';
import { adoptPrimary, awaitingFirstHost, gpuType, sameProbes, seededThresholds, type Fingerprint } from './verify';

/**
 * A re-take of GPU-class references: stored rows for these model/GPU-type pairs created before `after`
 * are ignored, so the next passing host of that type (or only the listed hotkeys) seeds a fresh one.
 * Used after f1b05fe (kitani-subnet-miner) turned MTP speculative decoding off for Qwen4: the RTX PRO 6000
 * references were captured with MTP on, and every MTP-off PRO 6000 host fails their token-spread check.
 */
export type Retake = { pairs: { model: string; gpu: string }[]; after: number; hotkeys?: ReadonlySet<string> };
export function referenceRetake(env: Record<string, string | undefined> = process.env): Retake | undefined {
  const list = env.KITANI_REFERENCE_RETAKE?.trim();
  if (!list) return;
  const pairs = list.split(',').map(p => p.trim()).filter(Boolean).map(p => {
    const i = p.lastIndexOf(':');
    const model = p.slice(0, i), gpu = p.slice(i + 1);
    if (i <= 0 || !/^[a-z0-9]{1,40}$/.test(gpu) || gpuType(gpu) !== gpu) throw Error(`Invalid KITANI_REFERENCE_RETAKE entry ${p}`);
    return { model, gpu };
  });
  const after = Date.parse(env.KITANI_REFERENCE_RETAKE_AFTER ?? '');
  if (!Number.isFinite(after)) throw Error('KITANI_REFERENCE_RETAKE_AFTER must be an ISO time');
  const hotkeys = env.KITANI_REFERENCE_RETAKE_HOTKEYS?.split(',').map(h => h.trim()).filter(Boolean);
  return { pairs, after, ...(hotkeys?.length ? { hotkeys: new Set(hotkeys) } : {}) };
}

/** GPU-class references kept in Postgres, so they survive restarts. */
export class References {
  constructor(private sql: SQL, private retake?: Retake) {}

  private retakes(model: string, hardware: string) { return !!this.retake?.pairs.some(p => p.model === model && p.gpu === gpuType(hardware)); }
  /** A stored row superseded by the re-take. Rows seeded by this re-take carry its stamp and are never retired by it. */
  retired(model: string, hardware: string, createdAt: Date | string, stamp?: unknown) {
    return this.retakes(model, hardware) && new Date(createdAt).getTime() < this.retake!.after && !(Number(stamp) >= this.retake!.after);
  }

  /** Attach stored references to the loaded fingerprints. Ones whose probes no longer match, or retired ones, are skipped. */
  async load(fingerprints: Map<string, Fingerprint>) {
    const rows = await this.sql`SELECT model, hardware, fingerprint, created_at FROM subnet_references ORDER BY created_at`;
    for (const r of rows as any[]) {
      const ref = (typeof r.fingerprint === 'string' ? JSON.parse(r.fingerprint) : r.fingerprint) as Fingerprint & { retake_after?: number };
      if (this.retired(r.model, r.hardware, r.created_at, ref.retake_after)) { console.log(`reference retired model=${r.model} hardware=${r.hardware}`); continue; }
      const fp = fingerprints.get(r.model);
      if (fp && awaitingFirstHost(fp) && sameProbes(fp, ref)) { adoptPrimary(fp, { ...ref, hardware: r.hardware }); continue; }
      if (!fp || !sameProbes(fp, ref) || fp.hardware === r.hardware || fp.variants?.some(v => v.hardware === r.hardware)) continue;
      (fp.variants ??= []).push({ ...ref, hardware: r.hardware, thresholds: seededThresholds(fp.thresholds) });
    }
  }

  /** Store a seeded reference. Returns the name it was stored under (a retired row keeps its name, so the
   *  re-take uses the next free `<type>refN`), or false when it was not stored. */
  async add(model: string, hardware: string, hotkey: string, fp: Fingerprint): Promise<string | false> {
    if (this.retake?.hotkeys && this.retakes(model, hardware) && !this.retake.hotkeys.has(hotkey)) return false;
    const base = hardware.replace(/ref\d+$/, '');
    const names = [hardware, ...(this.retakes(model, hardware) ? Array.from({ length: 8 }, (_, i) => `${base.slice(0, 35)}ref${i + 2}`) : [])];
    for (const name of names) {
      const rows = await this.sql`INSERT INTO subnet_references(model, hardware, hotkey, fingerprint)
        VALUES(${model}, ${name}, ${hotkey}, ${JSON.stringify({ ...fp, hardware: name, ...(this.retakes(model, hardware) ? { retake_after: this.retake!.after } : {}) })}::jsonb) ON CONFLICT DO NOTHING RETURNING model`;
      if (rows.length) return name;
    }
    return false;
  }
}
