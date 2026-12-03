import type { SQL } from 'bun';
import { adoptPrimary, awaitingFirstHost, sameProbes, seededThresholds, type Fingerprint } from './verify';

/** GPU-class references kept in Postgres, so they survive restarts. */
export class References {
  constructor(private sql: SQL) {}

  /** Attach stored references to the loaded fingerprints. Ones whose probes no longer match are skipped. */
  async load(fingerprints: Map<string, Fingerprint>) {
    const rows = await this.sql`SELECT model, hardware, fingerprint FROM subnet_references ORDER BY created_at`;
    for (const r of rows as any[]) {
      const fp = fingerprints.get(r.model);
      const ref = (typeof r.fingerprint === 'string' ? JSON.parse(r.fingerprint) : r.fingerprint) as Fingerprint;
      if (fp && awaitingFirstHost(fp) && sameProbes(fp, ref)) { adoptPrimary(fp, { ...ref, hardware: r.hardware }); continue; }
      if (!fp || !sameProbes(fp, ref) || fp.hardware === r.hardware || fp.variants?.some(v => v.hardware === r.hardware)) continue;
      (fp.variants ??= []).push({ ...ref, hardware: r.hardware, thresholds: seededThresholds(fp.thresholds) });
    }
  }

  async add(model: string, hardware: string, hotkey: string, fp: Fingerprint) {
    const rows = await this.sql`INSERT INTO subnet_references(model, hardware, hotkey, fingerprint)
      VALUES(${model}, ${hardware}, ${hotkey}, ${JSON.stringify(fp)}::jsonb) ON CONFLICT DO NOTHING RETURNING model`;
    return rows.length > 0;
  }
}
