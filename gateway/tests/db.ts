import { join } from 'node:path';
import { database } from '../src/lib/database';

/** Test database: must be a dedicated kitani_subnet_test database, never a real one. */
export function testDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || new URL(url).pathname !== '/kitani_subnet_test') throw new Error('TEST_DATABASE_URL must point at a kitani_subnet_test database');
  return database(url);
}
export async function initializeTestDatabase(sql: ReturnType<typeof database>) {
  for (const f of ['tests/api-schema.sql', 'schema/100-subnet.sql', 'schema/101-subnet-zdr.sql', 'schema/104-coldkey-zdr.sql', '../provider/schema/103-provider.sql', '../provider/schema/104-provider-coldkeys.sql', '../provider/schema/105-sumsub.sql', 'schema/106-verified-capacity.sql', '../provider/schema/107-legacy-identity.sql']) await sql.unsafe(await Bun.file(join(import.meta.dir, '..', f)).text());
  await sql.unsafe('TRUNCATE models, jobs, api_keys, subnet_served, subnet_checks, subnet_epochs, subnet_verifications, subnet_zdr_providers, subnet_zdr_coldkeys, subnet_zdr_legacy_migration, subnet_miner_bans, subnet_customer_wallets, subnet_capacity_identity_policy, provider_identity_bans, provider_sumsub_enrollments, provider_sumsub_identity_claims');
}
