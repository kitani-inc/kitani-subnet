import type {SQL} from 'bun';

const WEEK = 7*86400000;

// Catalog creation, never a miner reconnect or process start, starts the clock.
// Historical positives make maturity independent of who happens to be online.
export async function launchUntil(sql: SQL, model: string, now = Date.now()) {
  const [catalog] = await sql`SELECT created_at FROM models WHERE id=${model} AND status='public'`;
  const start = Date.parse(catalog?.created_at);
  if (!Number.isFinite(start) || now < start || now >= start + WEEK) return 0;
  const trusted = await sql`SELECT t.hotkey FROM subnet_load_tests t
    WHERE t.model=${model} AND t.conclusive AND t.output_check='pass' AND t.proven > 0
      AND EXISTS (SELECT 1 FROM subnet_served s JOIN jobs j ON j.id=s.job_id
        WHERE s.model=t.model AND s.hotkey=t.hotkey AND j.status='completed'
        AND j.charged_cost_usd > 0 OFFSET 99)
    GROUP BY t.hotkey LIMIT 2`;
  return trusted.length >= 2 ? 0 : start + WEEK;
}

export function startLaunchWindows(sql: SQL, models: readonly string[]) {
  const deadlines = new Map<string,number>();
  const refresh = async () => {
    const expiry = Date.now()+90000;
    for (const model of models) {
      try {
        deadlines.set(model, Math.min(expiry, await launchUntil(sql,model)));
      } catch {
        deadlines.delete(model);
        console.warn('launch_status_unavailable',model);
      }
    }
  };
  if (models.length) {
    void refresh();
    setInterval(refresh,60000).unref();
  }
  return (model:string) => (deadlines.get(model) ?? 0)>Date.now();
}
