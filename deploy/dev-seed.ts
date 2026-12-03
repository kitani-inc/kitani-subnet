// Dev only: stand-in API tables plus the dev model.
import { SQL } from 'bun';
const sql = new SQL(process.env.DATABASE_URL!);
await sql.unsafe(await Bun.file('/seed/api-schema.sql').text());
const model = process.env.DEV_MODEL ?? 'openai/gpt-oss-20b';
await sql`INSERT INTO models(id,context_length) VALUES(${model},32768) ON CONFLICT DO NOTHING`;
console.log('seeded'); await sql.close();
