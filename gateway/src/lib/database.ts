import { SQL } from 'bun';

/** Postgres connection for the gateway: the Kitani API's database, or a test database in tests. */
export function database(url: string, options: { tls?: { ca: string; rejectUnauthorized: true } } = {}) {
  return new SQL(url, { bigint: true, max: 20, connectionTimeout: 10, ...(options.tls ? { tls: options.tls } : {}) });
}

// Scripts with their own BEGIN/COMMIT must stay on one connection, including rollback on error.
export async function runMigration(pool: SQL, script: string) {
  const connection = await pool.reserve();
  try {
    await connection.unsafe(script);
  } catch (error) {
    await connection.unsafe('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}
