/**
 * Read-only check of a deployed database (and, when configured, its Supabase Storage bucket). Prints what it finds
 * and exits non-zero if anything is wrong. Never prints connection strings, keys or customer data.
 *
 *   pnpm --filter @gazelle/api db:check
 */
import { loadEnvFile } from '../src/config/dotenv.js';
loadEnvFile();
const { env } = await import('../src/config/env.js');
const { getPool, closePool, q } = await import('../src/db/pool.js');

const e = env();
const db = getPool();
const problems: string[] = [];
const line = (label: string, value: string | number) => console.log(`${label.padEnd(52)} ${value}`);

const [srv] = await q<any>(db, `SELECT current_setting('server_version') AS version, current_user AS role, current_schema() AS schema, coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS tls`);
line('PostgreSQL', srv.version);
line('Connected as / schema', `${srv.role} / ${srv.schema}`);
line('Connection encrypted (TLS)', srv.tls ? 'yes' : 'no');
line('Server certificate verified against DATABASE_SSL_CA', e.DATABASE_SSL_CA ? 'yes' : 'not configured');

const migrations = await q<any>(db, `SELECT name FROM schema_migration ORDER BY name`).catch(() => []);
line('Migrations applied', `${migrations.length} (latest ${migrations.at(-1)?.name ?? 'none'})`);
if (!migrations.length) problems.push('no migrations applied');

const [t] = await q<any>(db, `SELECT count(*)::int AS tables, count(*) FILTER (WHERE relrowsecurity)::int AS rls FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r','p')`);
line('Application tables', t.tables);

const apiRoles = (await q<any>(db, `SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') ORDER BY 1`)).map((r) => r.rolname);
if (apiRoles.length) {
  line('Tables with row-level security', `${t.rls} of ${t.tables}`);
  if (t.rls !== t.tables) problems.push(`${t.tables - t.rls} tables without row-level security`);
  const [g] = await q<any>(db, `SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE table_schema = current_schema() AND grantee = ANY($1)`, [apiRoles]);
  line('Supabase Data API grants on these tables', g.n);
  if (g.n) problems.push(`${g.n} table privileges held by ${apiRoles.join(', ')}`);
} else {
  line('Supabase Data API roles', 'not present (plain PostgreSQL)');
}

const count = async (sql: string) => (await q<any>(db, sql).catch(() => [{ n: 'n/a' }]))[0].n;
line('Staff users', await count(`SELECT count(*)::int AS n FROM app_user`));
line('Customers', await count(`SELECT count(*)::int AS n FROM customer`));
line('Facility requests', await count(`SELECT count(*)::int AS n FROM facility_request`));
line('Documents (versions)', await count(`SELECT count(*)::int AS n FROM document_version`));

if (e.STORAGE_BACKEND === 'supabase') {
  const r = await fetch(`${e.SUPABASE_URL!.replace(/\/+$/, '')}/storage/v1/bucket/${e.SUPABASE_STORAGE_BUCKET}`, { headers: { authorization: `Bearer ${e.SUPABASE_SERVICE_ROLE_KEY}`, apikey: e.SUPABASE_SERVICE_ROLE_KEY! } });
  if (r.ok) {
    const b = await r.json();
    line(`Storage bucket ${e.SUPABASE_STORAGE_BUCKET}`, b.public ? 'PUBLIC' : 'private');
    if (b.public) problems.push('the document bucket is public');
  } else {
    line(`Storage bucket ${e.SUPABASE_STORAGE_BUCKET}`, `not found yet (HTTP ${r.status}; created on the first upload)`);
    if (r.status === 401 || r.status === 403) problems.push('SUPABASE_SERVICE_ROLE_KEY was refused by Supabase Storage');
  }
}

await closePool();
if (problems.length) {
  console.error(`\nProblems:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log('\nAll checks passed.');
