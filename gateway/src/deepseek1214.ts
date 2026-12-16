import type { SQL } from 'bun';

export const DS1214 = 'openuncensored/deepseek-v4.1-flash-uncensored';
export const DS_SPEC = {model: DS1214, slots: 8, gpuUnits: 8};
export const validSize = (n: number) => n === 4 || n === 8;
export function validClass(key: string | null | undefined): boolean {
  const cards = key?.split(',') ?? [];
  return validSize(cards.length) && cards.every(c => c === 'rtxpro6000');
}
export const dsOperators = new Set((process.env.KITANI_DEEPSEEK_1214_HOTKEYS ?? '').split(',').map(x=>x.trim()).filter(Boolean));

// Never infer eligibility from the unsigned gpu_class field. A synthetic admission
// can precede SSH, but a customer request or witness replay must not.
export function validHardware(gpus: unknown): boolean {
  return Array.isArray(gpus) && validSize(gpus.length) &&
    gpus.every(g => g?.class === 'rtxpro6000' && typeof g.uuid === 'string' && g.uuid &&
      Number.isFinite(g.memory_gib) && g.memory_gib >= 90 && g.memory_gib <= 98) &&
    new Set(gpus.map(g=>g.uuid.toLowerCase())).size === gpus.length;
}

export function startDeepSeekChecks(sql: SQL) {
  let valid = new Map<string,number>();
  const refresh = async () => {
    const until = Date.now()+30_000;
    try {
      valid = await verifiedOperators(sql, [...dsOperators], until);
    } catch {
      valid.clear();
      console.warn('deepseek1214_hardware_unavailable');
    }
  };
  if (dsOperators.size) {
    void refresh();
    setInterval(refresh,10_000).unref();
  }
  return (hotkey:string) => (valid.get(hotkey) ?? 0) > Date.now();
}

export async function verifiedOperators(sql: SQL, operators: string[], until: number) {
  const rows = await sql`SELECT h.hotkey, r.gpus, r.checked_at FROM subnet_hardware_hosts h
    JOIN LATERAL (SELECT ok, checked_at, gpus FROM subnet_hardware_results
      WHERE hotkey=h.hotkey AND mode='active' ORDER BY checked_at DESC, id DESC LIMIT 1) r
      ON r.ok AND r.checked_at >= greatest(h.registered_at,now()-interval '24 hours')
    WHERE h.hotkey IN (SELECT jsonb_array_elements_text(${JSON.stringify(operators)}::text::jsonb))
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(r.gpus) g WHERE NOT EXISTS
        (SELECT FROM subnet_gpu_claims c WHERE c.uuid=g->>'uuid' AND c.hotkey=h.hotkey
         AND c.last_seen >= now()-interval '24 hours'))`;
  return new Map<string,number>(rows.filter((r:any)=>validHardware(r.gpus)).map((r:any)=>
    [r.hotkey,Math.min(until,new Date(r.checked_at).getTime()+86_400_000)]));
}
