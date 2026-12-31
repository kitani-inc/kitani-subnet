import type { SQL } from 'bun';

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
