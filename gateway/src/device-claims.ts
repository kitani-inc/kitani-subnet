import type { SQL } from 'bun';

export function deviceClaimer(sql: SQL) {
  return async (device: string, model: string, hotkey: string, expires: Date) => {
    if (!/^[a-f0-9]{64}$/.test(device)) throw new Error('Invalid verifier fingerprint');
    const rows = await sql`INSERT INTO subnet_device_claims(device, model, hotkey, expires)
      VALUES (${device}, ${model}, ${hotkey}, ${expires})
      ON CONFLICT(device,model) DO UPDATE SET hotkey=excluded.hotkey, expires=GREATEST(subnet_device_claims.expires,excluded.expires)
      WHERE subnet_device_claims.hotkey=excluded.hotkey OR subnet_device_claims.expires<=now() RETURNING model`;
    return rows.length === 1;
  };
}
