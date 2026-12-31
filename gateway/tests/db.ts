import { join } from 'node:path';
import { runMigration, database } from '../src/lib/database';

/** Test database: must be a dedicated kitani_subnet_test database, never a real one. */
export function testDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || new URL(url).pathname !== '/kitani_subnet_test') throw new Error('TEST_DATABASE_URL must point at a kitani_subnet_test database');
  return database(url);
}
export async function initializeTestDatabase(sql: ReturnType<typeof database>) {
  for (const f of ['tests/api-schema.sql', 'schema/100-subnet.sql', 'schema/101-subnet-zdr.sql', 'schema/104-coldkey-zdr.sql', '../provider/schema/103-provider.sql', '../provider/schema/104-provider-coldkeys.sql', '../provider/schema/105-sumsub.sql', 'schema/106-verified-capacity.sql', 'schema/106-hardware.sql', '../provider/schema/107-legacy-identity.sql']) await runMigration(sql, await Bun.file(join(import.meta.dir, '..', f)).text());
  await sql.begin(async tx => {
    const migration=await Bun.file(join(import.meta.dir,'../schema/107-paid-rosters.sql')).text();
    await tx.unsafe(migration.replace(/^BEGIN;\n/,'').replace(/COMMIT;\s*$/,'').replace(/^(?:GRANT|REVOKE).*subnet_paid_rosters.*;$/gm,''));
    const v2=await Bun.file(join(import.meta.dir,'../schema/108-emissions-v2.sql')).text();
    await tx.unsafe(v2.replace(/^--.*\n/gm,'').replace(/^BEGIN;\n/m,'').replace(/COMMIT;\s*$/,'').replace(/^(?:GRANT|REVOKE).*kitani_app;$/gm,''));
    const load=await Bun.file(join(import.meta.dir,'../schema/109-load-tests.sql')).text();
    await tx.unsafe(load.replace(/^--.*\n/gm,'').replace(/^BEGIN;\n/m,'').replace(/COMMIT;\s*$/,'').replace(/^(?:GRANT|REVOKE).*(?:kitani_app|PUBLIC);$/gm,''));
  });
  await runMigration(sql, await Bun.file(join(import.meta.dir,'../schema/111-verifier-reviews.sql')).text());
  await runMigration(sql, await Bun.file(join(import.meta.dir,'../schema/112-challenge-pause.sql')).text());
  const launch=await Bun.file(join(import.meta.dir,'../schema/113-deepseek-launch.sql')).text();
  await runMigration(sql, launch.replace(/^(?:GRANT|REVOKE).*;$/gm,''));
  const preferences=await Bun.file(join(import.meta.dir,'../schema/114-roster-preferences.sql')).text();
  await sql.unsafe(preferences.replace(/^(?:BEGIN|COMMIT|GRANT .*);$/gm,''));
  await sql.unsafe('TRUNCATE subnet_roster_preferences, subnet_model_launches, models, jobs, api_keys, subnet_served, subnet_checks, subnet_verifier_reviews, subnet_epochs, subnet_verifications, subnet_zdr_providers, subnet_zdr_coldkeys, subnet_zdr_legacy_migration, subnet_miner_bans, subnet_customer_wallets, subnet_hardware_hosts, subnet_gpu_claims, subnet_hardware_results, subnet_capacity_identity_policy, provider_identity_bans, provider_sumsub_enrollments, provider_sumsub_identity_claims, subnet_paid_rosters, subnet_roster_challenges, subnet_capacity_vesting, subnet_verified_persons, subnet_load_tests');
}

export async function enableZdr(sql: ReturnType<typeof database>, hotkey: string, coldkey: string) {
  await sql`INSERT INTO subnet_zdr_coldkeys(coldkey, status, verification_method, verification_source)
    VALUES (${coldkey}, 'verified', 'sumsub', 'sumsub:production') ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey,status)
    VALUES ('production',${coldkey},'approved') ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO subnet_zdr_providers(hotkey, coldkey, enabled) VALUES (${hotkey}, ${coldkey}, true)
    ON CONFLICT (hotkey) DO UPDATE SET coldkey = EXCLUDED.coldkey, enabled = true, updated_at = now()`;
}
