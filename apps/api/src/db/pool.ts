import pg from 'pg';
import { env } from '../config/env.js';

// bigint (int8) → JS number. Minor-unit amounts stay well within 2^53.
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('int8 value exceeds safe integer range');
  return n;
});
// numeric → number (ratios, rates). Exact money is stored as minor-unit bigint, never numeric.
pg.types.setTypeParser(1700, (v) => Number(v));
// date → keep as ISO string (no timezone shifting).
pg.types.setTypeParser(1082, (v) => v);

export type Db = pg.Pool | pg.PoolClient;

let pool: pg.Pool | undefined;

/**
 * Connection settings. With DATABASE_SSL_CA the server certificate is verified against that CA (the URL's own sslmode
 * is dropped, because node-postgres lets URL parameters override the ssl option). Without it, the URL decides.
 */
export function poolConfig(e: { DATABASE_URL: string; DATABASE_SSL_CA?: string; DATABASE_POOL_MAX: number }): pg.PoolConfig {
  const base = { max: e.DATABASE_POOL_MAX, idleTimeoutMillis: 30_000, statement_timeout: 30_000 };
  if (!e.DATABASE_SSL_CA) return { ...base, connectionString: e.DATABASE_URL };
  const raw = e.DATABASE_SSL_CA.trim();
  const ca = raw.startsWith('-----BEGIN') ? raw.replace(/\\n/g, '\n') : Buffer.from(raw, 'base64').toString('utf8');
  if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('DATABASE_SSL_CA is not a PEM certificate');
  const url = new URL(e.DATABASE_URL);
  for (const p of ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert', 'uselibpqcompat']) url.searchParams.delete(p);
  return { ...base, connectionString: url.toString(), ssl: { ca, rejectUnauthorized: true } };
}

export function getPool(): pg.Pool {
  pool ??= new pg.Pool(poolConfig(env()));
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}

export async function q<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T[]> {
  const res = await db.query(sql, params as any[]);
  return res.rows as T[];
}

export async function one<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T> {
  const rows = await q<T>(db, sql, params);
  if (rows.length !== 1) throw new Error(`Expected exactly one row, got ${rows.length}`);
  return rows[0]!;
}

export async function maybe<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T | undefined> {
  const rows = await q<T>(db, sql, params);
  return rows[0];
}

/** Run fn in a transaction. Serialization failures and deadlocks are retried. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((err?.code === '40001' || err?.code === '40P01') && attempt < retries) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}
