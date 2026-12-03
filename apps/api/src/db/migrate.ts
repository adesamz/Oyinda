import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { getPool, closePool } from './pool.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(log: (m: string) => void = console.log): Promise<void> {
  const pool = getPool();
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied = new Map((await pool.query('SELECT name, checksum FROM schema_migration')).rows.map((r) => [r.name, r.checksum]));
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    if (applied.has(file)) {
      if (applied.get(file) !== checksum) throw new Error(`Migration ${file} was modified after being applied. Create a new migration instead.`);
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migration(name, checksum) VALUES ($1,$2)', [file, checksum]);
      await client.query('COMMIT');
      log(`applied ${file}`);
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${file} failed: ${(e as Error).message}`);
    } finally {
      client.release();
    }
  }
  if (await lockDownDataApi(pool)) log('Supabase Data API roles have no access to application tables');
}

/** Row-level security on, and no privileges for Supabase's Data API roles, on every table in the current schema. */
export const LOCKDOWN_SQL = `DO $lock$
DECLARE
  r record;
  s text := current_schema();
  roles text := (SELECT string_agg(quote_ident(rolname), ', ') FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role'));
BEGIN
  FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = s AND c.relkind IN ('r','p') AND NOT c.relrowsecurity LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', s, r.relname);
  END LOOP;
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %s', s, roles);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %s', s, roles);
  EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM %s', s, roles);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %s', s, roles);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %s', s, roles);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM %s', s, roles);
END
$lock$`;

/**
 * Supabase publishes every table in the exposed schemas through its Data API (PostgREST) to the `anon`,
 * `authenticated` and `service_role` roles. Credit360 never uses that API: all access goes through the
 * application server, which connects as the table owner. So, on any database where those roles exist, every
 * application table has row-level security switched on with no policies, and those roles hold no privileges on the
 * schema's tables, sequences or functions, now or for objects created later. Runs after every migration, so new
 * tables are covered too. A no-op on plain PostgreSQL. Returns whether it applied.
 */
export async function lockDownDataApi(db: { query: (sql: string) => Promise<{ rows: any[] }> }): Promise<boolean> {
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')`);
  if (!rows[0]?.n) return false;
  await db.query(LOCKDOWN_SQL);
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  migrate()
    .then(() => closePool())
    .catch(async (e) => {
      console.error(e.message);
      await closePool();
      process.exit(1);
    });
}
