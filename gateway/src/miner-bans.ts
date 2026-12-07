import type { SQL } from 'bun';

const SS58 = /^5[1-9A-HJ-NP-Za-km-z]{47}$/;

function readKeys(name: string): Set<string> {
  const keys = (process.env[name] ?? '').split(/[\s,]+/).filter(Boolean);
  if (keys.some(key => !SS58.test(key))) {
    throw new Error(`Invalid SN132 account in ${name}`);
  }
  return new Set(keys);
}

// Merge configured bans, API operator bans and permanent provider identity bans.
const envHotkeys = readKeys('KITANI_BANNED_HOTKEYS');
const envColdkeys = readKeys('KITANI_BANNED_COLDKEYS');
let dbHotkeys = new Set<string>(), dbColdkeys = new Set<string>();

export function isBlockedMiner(hotkey: string, coldkey?: string): boolean {
  return envHotkeys.has(hotkey) || dbHotkeys.has(hotkey) ||
    (coldkey !== undefined && (envColdkeys.has(coldkey) || dbColdkeys.has(coldkey)));
}

/** Load the active bans from api2's table. A database without the table (api2 migration 028 not yet
 *  applied) keeps the environment list only. A failed read throws and the caller keeps the last
 *  list: bans never silently lapse on a transient error. Returns true when the list changed. */
export async function refreshMinerBans(sql: SQL): Promise<boolean> {
  const [sources] = await sql`SELECT to_regclass('public.subnet_miner_bans') IS NOT NULL AS api,
    to_regclass('public.provider_identity_bans') IS NOT NULL AS provider`;
  if (!sources.api && !sources.provider) return false;
  const rows = sources.api
    ? await sql`SELECT account, kind FROM public.subnet_miner_bans WHERE lifted_at IS NULL` : [];
  if (sources.provider) {
    const permanent = await sql`SELECT coldkey AS account, 'coldkey' AS kind FROM public.provider_identity_bans`;
    rows.push(...permanent);
  }
  const hot = new Set<string>(), cold = new Set<string>();
  for (const r of rows as { account: string; kind: string }[]) {
    if (!SS58.test(r.account)) continue;
    (r.kind === 'coldkey' ? cold : hot).add(r.account);
  }
  const same = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every(x => b.has(x));
  const changed = !same(hot, dbHotkeys) || !same(cold, dbColdkeys);
  dbHotkeys = hot; dbColdkeys = cold;
  return changed;
}

/** Await the initial load before listening. A failed initial read prevents startup; later failures
 * retain the loaded bans. `onChange` disconnects newly banned miners on subsequent refreshes. */
export async function startMinerBanRefresh(sql: SQL, onChange: () => void, everyMs = 60_000) {
  await refreshMinerBans(sql);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { if (await refreshMinerBans(sql)) onChange(); }
    catch (error) { console.warn('miner ban refresh failed; keeping the previous list:', error instanceof Error ? error.message : 'unknown error'); }
    finally { running = false; }
  };
  const timer = setInterval(tick, everyMs);
  return () => clearInterval(timer);
}

/** Tests only. */
export function setDatabaseBans(hotkeys: Iterable<string>, coldkeys: Iterable<string>) {
  dbHotkeys = new Set(hotkeys); dbColdkeys = new Set(coldkeys);
}

/** Wallets the customer is linked to, as api2 sends them (x-kitani-avoid-wallets). A malformed list is
 *  rejected rather than partly used: api2 is the only caller, and a partial list could self-route. */
export function parseAvoidWallets(header: string | null): Set<string> {
  const wallets = (header ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (wallets.length > 64 || wallets.some(w => !SS58.test(w))) throw new Error('invalid_avoid_wallets');
  return new Set(wallets);
}
