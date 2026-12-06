import type { SQL } from 'bun';

export interface ZdrPolicy {
  approvedHotkeys(sessionOwner?: (hotkey: string) => string | undefined, disarmObsolete?: boolean): Promise<ReadonlySet<string>>;
}

interface OwnerSnapshot {
  owners: Record<string, string>;
  block: number;
  synced_at: number;
}

const addressPattern = /^[1-9A-HJ-NP-Za-km-z]{48}$/;
export async function readOwnerSnapshot(registryUrl: string, netuid: number): Promise<OwnerSnapshot & { uids: Record<string, number> }> {
  const response = await fetch(registryUrl + '/v1/owners', { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw new Error('ZDR ownership registry unavailable');
  const snapshot = await response.json();
  const age = Date.now() / 1000 - snapshot?.synced_at;
  const owners = snapshot?.owners, uids = snapshot?.uids;
  const ownersAreComplete = owners && uids && typeof owners === 'object' && typeof uids === 'object' &&
    !Array.isArray(owners) && !Array.isArray(uids) && Object.keys(owners).length > 0 &&
    Object.keys(owners).length === Object.keys(uids).length && new Set(Object.values(uids)).size === Object.keys(uids).length &&
    Object.entries(owners).every(([hot, cold]) => addressPattern.test(hot) && typeof cold === 'string' &&
      addressPattern.test(cold) && Object.hasOwn(uids, hot) && Number.isSafeInteger(uids[hot]) && uids[hot] >= 0 && uids[hot] <= 65535);
  if (snapshot?.netuid !== netuid || !Number.isSafeInteger(snapshot.block) || snapshot.block <= 0 ||
      !Number.isFinite(snapshot.synced_at) || age < -1 || age >= 600 ||
      !ownersAreComplete) {
    throw new Error('Invalid or stale ZDR ownership snapshot');
  }
  return snapshot;
}

/** Each pick and retry reads the latest verified consents and metagraph, without a process cache. */
export class DatabaseZdrPolicy implements ZdrPolicy {
  constructor(private sql: SQL, private ownerSnapshot: () => Promise<OwnerSnapshot>) {}

  /** Disarm an old consent permanently once a newer metagraph observes a different owner or no registration. */
  async disableObsoleteBindings(): Promise<number> {
    const snapshot = await this.ownerSnapshot();
    const rows = await this.sql<{ hotkey: string; coldkey: string }[]>`SELECT hotkey, coldkey
      FROM subnet_zdr_providers WHERE enabled AND coldkey IS NOT NULL`;
    return this.clearMismatches(snapshot, rows);
  }

  private async clearMismatches(snapshot: OwnerSnapshot, rows: {hotkey: string; coldkey: string}[]): Promise<number> {
    const obsolete = rows.filter(row => snapshot.owners[row.hotkey] !== row.coldkey);
    if (!obsolete.length) return 0;
    // Pair each observed hotkey with its previous owner. Compare both in SQL so a
    // concurrent transfer or new consent cannot be overwritten by this observation.
    const hotkeys = obsolete.map(row => row.hotkey).join(',');
    const coldkeys = obsolete.map(row => row.coldkey).join(',');
    const changed = await this.sql`UPDATE subnet_zdr_providers p SET enabled = false, updated_at = now()
      FROM unnest(string_to_array(${hotkeys}, ','),string_to_array(${coldkeys}, ',')) AS old(hotkey,coldkey)
      WHERE p.hotkey=old.hotkey AND p.coldkey=old.coldkey AND p.enabled
        AND p.updated_at <= to_timestamp(${snapshot.synced_at}) RETURNING p.hotkey`;
    return changed.length;
  }

  async approvedHotkeys(sessionOwner?: (hotkey: string) => string | undefined, disarmObsolete = false): Promise<ReadonlySet<string>> {
    const snapshot = await this.ownerSnapshot();
    const rows = await this.sql<{ hotkey: string; coldkey: string }[]>`SELECT p.hotkey, p.coldkey FROM subnet_zdr_providers p
        JOIN subnet_zdr_coldkeys c ON c.coldkey = p.coldkey
        WHERE p.enabled AND NOT p.operator_blocked AND c.status = 'verified'`;
    // Persist changes seen by a dispatch too: an owner switch may reverse before the next background tick.
    if (disarmObsolete) await this.clearMismatches(snapshot, rows);
    return new Set(rows.filter(({ hotkey, coldkey }) => snapshot.owners[hotkey] === coldkey &&
      (!sessionOwner || sessionOwner(hotkey) === coldkey)).map(({ hotkey }) => String(hotkey)));
  }
}
