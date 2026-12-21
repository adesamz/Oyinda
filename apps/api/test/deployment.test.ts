import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env, setEnvForTests } from '../src/config/env.js';
import { lockDownDataApi } from '../src/db/migrate.js';
import { poolConfig } from '../src/db/pool.js';
import { deleteObject, getObject, putObject, resetStorageBackend } from '../src/modules/documents/storage.js';

/** Hosted deployment (Supabase): database TLS, the Data API lockdown and the Supabase Storage backend. */

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUTESTONLY\n-----END CERTIFICATE-----\n';

describe('database connection settings', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@pooler.example.test:5432/postgres?sslmode=require', DATABASE_POOL_MAX: 7 };

  it('verifies the server certificate against the configured CA and drops the URL sslmode', () => {
    const c = poolConfig({ ...base, DATABASE_SSL_CA: PEM });
    expect(c.ssl).toEqual({ ca: PEM.trim(), rejectUnauthorized: true });
    expect(c.connectionString).not.toMatch(/sslmode/);
    expect(c.max).toBe(7);
  });

  it('accepts the CA base64-encoded or with escaped newlines, and rejects anything that is not a certificate', () => {
    expect((poolConfig({ ...base, DATABASE_SSL_CA: Buffer.from(PEM).toString('base64') }).ssl as any).ca).toContain('BEGIN CERTIFICATE');
    expect((poolConfig({ ...base, DATABASE_SSL_CA: PEM.trim().replace(/\n/g, '\\n') }).ssl as any).ca).toBe(PEM.trim());
    expect(() => poolConfig({ ...base, DATABASE_SSL_CA: 'not-a-certificate' })).toThrow(/PEM/);
  });

  it('leaves the URL in charge when no CA is configured', () => {
    const c = poolConfig(base);
    expect(c.connectionString).toBe(base.DATABASE_URL);
    expect(c.ssl).toBeUndefined();
  });
});

describe('Supabase Data API lockdown', () => {
  const ROLES = ['anon', 'authenticated', 'service_role'];
  let c: pg.Client;
  let created: string[] = [];

  beforeAll(async () => {
    c = new pg.Client({ connectionString: env().DATABASE_URL });
    await c.connect();
    const existing = (await c.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1)', [ROLES])).rows.map((r) => r.rolname);
    created = ROLES.filter((r) => !existing.includes(r));
    for (const r of created) await c.query(`CREATE ROLE ${r} NOLOGIN`);
    await c.query('DROP SCHEMA IF EXISTS lockdown_test CASCADE; CREATE SCHEMA lockdown_test; SET search_path = lockdown_test');
    // Mirror Supabase's defaults: the Data API roles are granted everything in the exposed schema.
    await c.query(`CREATE TABLE customer_secret (id int PRIMARY KEY, bvn text); CREATE SEQUENCE ref_seq;
      GRANT USAGE ON SCHEMA lockdown_test TO ${ROLES.join(', ')};
      GRANT ALL ON ALL TABLES IN SCHEMA lockdown_test TO ${ROLES.join(', ')};
      GRANT ALL ON ALL SEQUENCES IN SCHEMA lockdown_test TO ${ROLES.join(', ')};
      ALTER DEFAULT PRIVILEGES IN SCHEMA lockdown_test GRANT ALL ON TABLES TO ${ROLES.join(', ')}`);
  });

  afterAll(async () => {
    await c.query('DROP SCHEMA IF EXISTS lockdown_test CASCADE');
    for (const r of created) await c.query(`DROP ROLE ${r}`); // the schema, and with it every grant, is already gone
    await c.end();
  });

  it('switches on row-level security and removes every Data API privilege, including for tables created later', async () => {
    expect(await lockDownDataApi(c)).toBe(true);
    await c.query('CREATE TABLE created_later (id int)');
    expect(await lockDownDataApi(c)).toBe(true); // runs after every migration, so later tables are covered too
    const rls = (await c.query(`SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'lockdown_test'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows;
    expect(rls).toEqual([{ relname: 'created_later', relrowsecurity: true }, { relname: 'customer_secret', relrowsecurity: true }]);
    for (const role of ROLES) {
      for (const t of ['customer_secret', 'created_later']) {
        const { rows } = await c.query(`SELECT has_table_privilege($1, $2, 'SELECT') OR has_table_privilege($1, $2, 'INSERT') OR has_table_privilege($1, $2, 'UPDATE') OR has_table_privilege($1, $2, 'DELETE') AS any`, [role, `lockdown_test.${t}`]);
        expect(rows[0].any, `${role} on ${t}`).toBe(false);
      }
      expect((await c.query(`SELECT has_sequence_privilege($1, 'lockdown_test.ref_seq', 'USAGE') AS u`, [role])).rows[0].u).toBe(false);
    }
    // The application connects as the table owner and is unaffected.
    await c.query(`INSERT INTO customer_secret VALUES (1, 'x')`);
    expect((await c.query('SELECT count(*)::int AS n FROM customer_secret')).rows[0].n).toBe(1);
  });
});

describe('Supabase Storage backend', () => {
  const objects = new Map<string, Buffer>();
  const seen: { method: string; url: string; auth?: string }[] = [];
  let bucket: { id: string; public: boolean } | undefined;
  let server: Server;
  const saved = env();
  const body = (req: IncomingMessage) => new Promise<Buffer>((res) => { const parts: Buffer[] = []; req.on('data', (d) => parts.push(d)); req.on('end', () => res(Buffer.concat(parts))); });

  beforeAll(async () => {
    // A stand-in for the Supabase Storage REST API: the routes and responses this backend relies on.
    server = createServer(async (req, res) => {
      const u = req.url!;
      seen.push({ method: req.method!, url: u, auth: req.headers.authorization });
      const send = (status: number, payload: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
      if (req.headers.authorization !== 'Bearer test-service-role-key-not-a-secret' || req.headers.apikey !== 'test-service-role-key-not-a-secret') return send(403, { error: 'Unauthorized' });
      if (req.method === 'GET' && u.startsWith('/storage/v1/bucket/')) return bucket ? send(200, bucket) : send(400, { statusCode: '404', error: 'Bucket not found' });
      if (req.method === 'POST' && u === '/storage/v1/bucket') { const b = JSON.parse((await body(req)).toString()); bucket = { id: b.id, public: b.public }; return send(200, { name: b.id }); }
      const m = /^\/storage\/v1\/object\/credit360-documents\/(.+)$/.exec(u);
      if (req.method === 'POST' && m) { objects.set(m[1]!, await body(req)); return send(200, { Key: m[1] }); }
      if (req.method === 'GET' && m) { const o = objects.get(m[1]!); if (!o) return send(400, { statusCode: '404' }); res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(o); }
      if (req.method === 'DELETE' && u === '/storage/v1/object/credit360-documents') { for (const p of JSON.parse((await body(req)).toString()).prefixes) objects.delete(p); return send(200, []); }
      return send(404, { error: 'unexpected route' });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    setEnvForTests({ ...saved, STORAGE_BACKEND: 'supabase', SUPABASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-not-a-secret', SUPABASE_STORAGE_BUCKET: 'credit360-documents' });
    resetStorageBackend();
  });

  afterAll(async () => {
    setEnvForTests(saved);
    resetStorageBackend();
    await new Promise((r) => server.close(r));
  });

  it('creates a private bucket, stores only ciphertext and reads it back', async () => {
    const plain = Buffer.from('Board resolution of DEMO Ltd — confidential');
    const v = await putObject(plain);
    expect(bucket).toEqual({ id: 'credit360-documents', public: false });
    const stored = objects.get(`${v.storageKey.slice(0, 2)}/${v.storageKey.slice(2, 4)}/${v.storageKey}`)!;
    expect(stored).toBeDefined();
    expect(stored.includes(Buffer.from('confidential'))).toBe(false);
    const back = await getObject({ storage_key: v.storageKey, enc_wrapped_key: v.wrappedKey, enc_iv: v.iv, enc_tag: v.tag });
    expect(back.equals(plain)).toBe(true);
    await deleteObject(v.storageKey);
    expect(objects.size).toBe(0);
    expect(seen.every((s) => s.auth === 'Bearer test-service-role-key-not-a-secret')).toBe(true);
    expect(seen.filter((s) => s.url === '/storage/v1/bucket').length).toBe(1); // bucket checked once per process
  });

  it('refuses a bucket that has been made public', async () => {
    bucket = { id: 'credit360-documents', public: true };
    resetStorageBackend();
    await expect(putObject(Buffer.from('x'))).rejects.toThrow(/is public/);
    bucket = { id: 'credit360-documents', public: false };
  });

  it('refuses invalid storage keys before any request is made', async () => {
    await expect(deleteObject('../../etc/passwd')).rejects.toThrow(/Invalid storage key/);
  });
});

describe('Supabase setup script (deploy/supabase-setup.sql)', () => {
  it('contains every migration, with the checksum the migrator expects, so it cannot fall behind the schema', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const script = readFileSync(new URL('../../../deploy/supabase-setup.sql', import.meta.url), 'utf8');
    const dir = new URL('../src/db/migrations/', import.meta.url);
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql'))) {
      const checksum = createHash('sha256').update(readFileSync(new URL(f, dir), 'utf8')).digest('hex');
      expect(script, `${f} is missing or changed: regenerate with pnpm --filter @gazelle/api supabase:sql`).toContain(`VALUES ('${f}', '${checksum}')`);
    }
    expect(script).toMatch(/^BEGIN;$/m);
    expect(script.trimEnd()).toMatch(/COMMIT;$/);
    expect(script).not.toMatch(/^\\/m); // no psql meta-commands: the Supabase SQL Editor is not psql
  });
});

describe('split hosting (web app on Vercel, API on Render)', () => {
  const build = async (vars: Record<string, string | undefined>) => {
    const saved = { WEB_DIST_DIR: process.env.WEB_DIST_DIR, SERVE_WEB_APP: process.env.SERVE_WEB_APP };
    Object.assign(process.env, vars);
    for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k];
    try {
      const { buildApp } = await import('../src/http/app.js');
      return await buildApp({ logger: false });
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  const webDist = async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const d = mkdtempSync(join(tmpdir(), 'web-dist-'));
    writeFileSync(join(d, 'index.html'), '<!doctype html><title>Credit360</title>');
    return d;
  };

  it('serves the built web app by default (single-container hosting)', async () => {
    const app = await build({ WEB_DIST_DIR: await webDist(), SERVE_WEB_APP: undefined });
    const r = await app.inject({ method: 'GET', url: '/work/tasks' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('Credit360');
    await app.close();
  });

  it('with SERVE_WEB_APP=false, answers as an API only: no web app, API and health unchanged', async () => {
    const app = await build({ WEB_DIST_DIR: await webDist(), SERVE_WEB_APP: 'false' });
    const page = await app.inject({ method: 'GET', url: '/work/tasks' });
    expect(page.statusCode).toBe(404);
    expect(page.json().error.code).toBe('NOT_FOUND');
    expect((await app.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/meta' })).statusCode).toBe(200);
    await app.close();
  });

  it('rejects state-changing requests whose Origin is not WEB_ORIGIN (e.g. the API host itself)', async () => {
    const app = await build({ SERVE_WEB_APP: 'false' });
    const r = await app.inject({ method: 'POST', url: '/api/auth/staff/login', headers: { origin: 'https://credit360-staging-api.onrender.com', 'content-type': 'application/json' }, payload: { username: 'x', password: 'y' } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('CSRF');
    await app.close();
  });
});
