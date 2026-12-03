import type {SQL} from 'bun';
export interface ZdrPolicy {approvedHotkeys():Promise<ReadonlySet<string>>}
/** Read at each dispatch/retry: revocations are not hidden by a process cache. */
export class DatabaseZdrPolicy implements ZdrPolicy {
  constructor(private sql:SQL){}
  async approvedHotkeys():Promise<ReadonlySet<string>>{
    const rows=await this.sql`SELECT hotkey FROM subnet_zdr_providers WHERE enabled=true`;
    return new Set(rows.map((row:any)=>String(row.hotkey)));
  }
}
