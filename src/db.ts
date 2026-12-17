import pg from 'pg';
import { config } from './config.js';

// Every money column is an integer count of cents. node-pg returns 64-bit
// integers as strings to protect against float rounding, which is not a risk
// here, and parsing them keeps the route handlers free of casts.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,

  // Booking writes are a handful of fast statements, so connections free up
  // quickly and a small pool is enough. It also keeps Postgres from being
  // swamped once several API instances point at the same primary.
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

export type Tx = pg.PoolClient;

/**
 * Runs `fn` inside a transaction and always gives the connection back.
 *
 * Keep the body short. Anything slow, anything that crosses the network,
 * belongs outside it, or the row locks it holds will queue up every other
 * request behind it.
 */
export async function withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
