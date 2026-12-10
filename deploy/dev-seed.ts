// Dev only: stand-in API tables plus the dev model.
import { SQL } from 'bun';
const sql = new SQL(process.env.DATABASE_URL!);
for (const path of ['/seed/api-schema.sql', '/app/schema/100-subnet.sql', '/app/schema/101-subnet-zdr.sql',
  '/app/schema/104-coldkey-zdr.sql', '/seed/provider-schema/103-provider.sql',
  '/seed/provider-schema/104-provider-coldkeys.sql', '/seed/provider-schema/105-sumsub.sql', '/app/schema/106-verified-capacity.sql', '/seed/provider-schema/107-legacy-identity.sql', '/seed/provider-schema/108-kyc-sessions.sql', '/seed/provider-schema/110-kyc-handoffs.sql','/seed/provider-schema/111-fraud-events.sql'])
  await sql.unsafe(await Bun.file(path).text());
const model = process.env.DEV_MODEL ?? 'openai/gpt-oss-20b';
await sql`INSERT INTO models(id,context_length) VALUES(${model},32768) ON CONFLICT DO NOTHING`;
console.log('seeded'); await sql.close();
