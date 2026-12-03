import { SQL } from 'bun';

/** Postgres connection for the gateway: the Kitani API's database, or a test database in tests. */
export function database(url: string, options: { tls?: { ca: string; rejectUnauthorized: true } } = {}) {
  return new SQL(url, { bigint: true, max: 20, connectionTimeout: 10, ...(options.tls ? { tls: options.tls } : {}) });
}
