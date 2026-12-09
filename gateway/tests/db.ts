import { join } from 'node:path';
import { database } from '../src/lib/database';

/** Test database: must be a dedicated kitani_subnet_test database, never a real one. */
export function testDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || new URL(url).pathname !== '/kitani_subnet_test') throw new Error('TEST_DATABASE_URL must point at a kitani_subnet_test database');
  return database(url);
}
export async function initializeTestDatabase(sql: ReturnType<typeof database>) {
  for (const f of ['tests/api-schema.sql', 'schema/100-subnet.sql', 'schema/101-subnet-zdr.sql', 'schema/104-coldkey-zdr.sql', '../provider/schema/103-provider.sql', '../provider/schema/104-provider-coldkeys.sql', 'schema/106-verified-capacity.sql', 'schema/106-hardware.sql']) await sql.unsafe(await Bun.file(join(import.meta.dir, '..', f)).text());
  await sql.begin(async tx => {
    const migration=await Bun.file(join(import.meta.dir,'../schema/107-paid-rosters.sql')).text();
    await tx.unsafe(migration.replace(/^BEGIN;\n/,'').replace(/COMMIT;\s*$/,'').replace(/^(?:GRANT|REVOKE).*subnet_paid_rosters.*;$/gm,''));
    const v2=await Bun.file(join(import.meta.dir,'../schema/108-emissions-v2.sql')).text();
    await tx.unsafe(v2.replace(/^--.*\n/gm,'').replace(/^BEGIN;\n/m,'').replace(/COMMIT;\s*$/,'').replace(/^(?:GRANT|REVOKE).*kitani_app;$/gm,''));
    const load=await Bun.file(join(import.meta.dir,'../schema/109-load-tests.sql')).text();
    await tx.unsafe(load.replace(/^--.*\n/gm,'').replace(/^BEGIN;\n/m,'').replace(/COMMIT;\s*$/,'').replace(/^(?:GRANT|REVOKE).*(?:kitani_app|PUBLIC);$/gm,''));
  });
  await sql.unsafe('TRUNCATE models, jobs, api_keys, subnet_served, subnet_checks, subnet_epochs, subnet_verifications, subnet_zdr_providers, subnet_zdr_coldkeys, subnet_zdr_legacy_migration, subnet_miner_bans, subnet_customer_wallets, subnet_hardware_hosts, subnet_gpu_claims, subnet_hardware_results, subnet_capacity_identity_policy, subnet_paid_rosters, subnet_roster_challenges, subnet_capacity_vesting, subnet_verified_persons, subnet_load_tests');
}
