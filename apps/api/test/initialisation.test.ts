import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, db, getApp } from './helpers.js';
import { getPool, maybe, q } from '../src/db/pool.js';
import { env, loadEnv } from '../src/config/env.js';
import { decryptField } from '../src/lib/crypto.js';
import { SYSTEM } from '../src/modules/audit/audit.js';
import { bootstrapAdministrator } from '../src/modules/identity/bootstrap.js';
import { verifyPassword } from '../src/modules/identity/password.js';
import { initialiseDemoStaffPasswords } from '../src/modules/identity/staff-credentials.js';
import { hotp, totpStep } from '../src/modules/identity/totp.js';
import { describeError, recordStage, SeedStepError } from '../src/seed/demo.js';
import { initialise } from '../src/seed/initialise.js';

/**
 * Start-up initialisation of a hosted DEMO deployment: configuration guards, DEMO staff temporary passwords, the
 * first-administrator bootstrap, sanitised diagnostics and the stage record. Fixed test-only passwords; not secrets.
 */

let app: Awaited<ReturnType<typeof getApp>>;
const tag = Math.random().toString(36).slice(2, 7);
const PW = 'Kilimanjaro#Sunrise2026q';
const actor = { ...SYSTEM, label: 'test' };
const saved = { ...env() };
const setEnv = (o: Record<string, unknown>) => Object.assign(env() as any, o);

async function newUser(username: string, opts: { demo: boolean; roles: string[] }) {
  const [u] = await q<{ id: string }>(db(), `INSERT INTO app_user(ad_username, display_name, email, business_unit_code, directorate_code, is_demo, source)
    SELECT $1, 'Test Officer', $2, b.code, b.directorate_code, $3, 'MANUAL' FROM business_unit b WHERE b.code='LAG-COMM-1' RETURNING id`, [username, `${username}@altbank.demo`, opts.demo]);
  for (const r of opts.roles) await q(db(), 'INSERT INTO user_role(user_id, role_code) VALUES ($1,$2)', [u!.id, r]);
  return u!.id;
}
const roles = async (username: string) => (await q<{ role_code: string }>(db(), 'SELECT r.role_code FROM user_role r JOIN app_user u ON u.id=r.user_id WHERE u.ad_username=$1 ORDER BY 1', [username])).map((r) => r.role_code);

/** Password, then the authenticator (enrolled on first sign-in), as a person would at /staff/login. */
async function signIn(username: string, password: string) {
  const c = new Client(app);
  const r = await c.post('/api/auth/staff/login', { username, password });
  if (r.status !== 200) return { c, r };
  const secret = r.body.data.mfa === 'ENROL' ? r.body.data.enrolment.secret : decryptField((await q<any>(db(), 'SELECT mfa_secret_enc FROM app_user WHERE ad_username=$1', [username]))[0].mfa_secret_enc);
  await q(db(), 'UPDATE app_user SET mfa_last_step=NULL WHERE ad_username=$1', [username]);
  const m = await c.post('/api/auth/staff/mfa/verify', { code: hotp(secret, totpStep()) });
  return { c, r, m };
}

beforeAll(async () => {
  app = await getApp();
  setEnv({ STAFF_AUTH_MODE: 'local' });
});
afterAll(() => { setEnv({ STAFF_AUTH_MODE: saved.STAFF_AUTH_MODE, APP_ENV: saved.APP_ENV, BOOTSTRAP_ADMIN_USERNAME: undefined }); });

describe('deployment configuration guards', () => {
  const base = { DATABASE_URL: 'postgres://u:p@db.example.test:5432/x', HMAC_KEY: 'k'.repeat(44), DATA_KEY: 'k'.repeat(44) } as any;

  it('a built container must say which environment it is and where it is served from', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' })).toThrow(/APP_ENV.*WEB_ORIGIN/);
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', APP_ENV: 'staging' })).toThrow(/WEB_ORIGIN/);
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', APP_ENV: 'staging', WEB_ORIGIN: 'https://credit360.example.test' })).not.toThrow();
  });

  it('refuses a DEMO staff password in production', () => {
    const prod = { ...base, APP_ENV: 'production', CBA_MODE: 'live', IDENTITY_MODE: 'live', MESSAGING_MODE: 'live', BUREAU_MODE: 'live', RARORAC_MODE: 'live', AV_MODE: 'live', AD_MODE: 'mock', STAFF_AUTH_MODE: 'local', STAFF_LOCAL_AUTH_APPROVAL_REF: 'ISEC-WAIVER-2026-014' };
    expect(() => loadEnv(prod)).not.toThrow();
    expect(() => loadEnv({ ...prod, DEMO_STAFF_PASSWORD: PW })).toThrow(/DEMO_STAFF_PASSWORD/);
  });

  it('keeps the connection pool inside the Supabase pooler limit unless told otherwise', () => {
    const pooler = 'postgresql://postgres.ref:p@aws-1-eu-west-1.pooler.supabase.com:5432/postgres';
    expect(loadEnv({ ...base, DATABASE_URL: pooler }).DATABASE_POOL_MAX).toBe(5);
    expect(loadEnv({ ...base, DATABASE_URL: pooler, DATABASE_POOL_MAX: '9' }).DATABASE_POOL_MAX).toBe(9);
    expect(loadEnv(base).DATABASE_POOL_MAX).toBe(20);
  });
});

describe('sanitised diagnostics', () => {
  it('reports the step, status and error code only', () => {
    expect(describeError(new SeedStepError('staff sign-in for demo.rm', 500, 'INTERNAL'))).toBe('staff sign-in for demo.rm failed: HTTP 500 INTERNAL');
    expect(describeError(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' }))).toBe('database or network error ECONNREFUSED');
  });

  it('never repeats connection strings, keys or stack traces', () => {
    const m = describeError(new Error(`could not reach postgresql://postgres.ref:S3cretPass@host:5432/postgres with key ${'A'.repeat(44)}\n    at secret (/app/x.ts:1:1)`));
    expect(m).not.toMatch(/S3cretPass|AAAAAAAA|at secret/);
    expect(m).toContain('[connection string]');
    expect(describeError(new Error('x'.repeat(500))).length).toBeLessThanOrEqual(200);
  });

  it('records each stage with its attempts', async () => {
    await recordStage(db(), `test:${tag}`, 'FAILED', 'first try');
    await recordStage(db(), `test:${tag}`, 'COMPLETE');
    expect(await maybe(db(), 'SELECT status, attempts, detail FROM initialisation_state WHERE stage=$1', [`test:${tag}`])).toEqual({ status: 'COMPLETE', attempts: 2, detail: null });
  });
});

describe('DEMO staff temporary passwords', () => {
  it('hashes with the staff password scheme, records history and audit, and is idempotent (rolled back afterwards)', async () => {
    const c = await getPool().connect();
    await c.query('BEGIN');
    try {
      const expected = (await c.query(`SELECT ad_username FROM app_user WHERE is_demo AND status='ACTIVE' AND password_hash IS NULL AND ad_username <> 'demo.superadmin'`)).rows.map((r) => r.ad_username);
      expect(expected.length).toBeGreaterThan(0);
      expect(await initialiseDemoStaffPasswords(c, actor, PW, { exclude: ['DEMO.SUPERADMIN'] })).toBe(expected.length);
      const rows = (await c.query(`SELECT ad_username, password_hash, (SELECT count(*)::int FROM staff_password_history h WHERE h.user_id=u.id) AS hist FROM app_user u WHERE ad_username = ANY($1)`, [expected])).rows;
      for (const r of rows) {
        expect(r.password_hash).toMatch(/^scrypt\$/);
        expect(r.password_hash).not.toContain(PW);
        expect(r.hist).toBe(1);
      }
      expect(await verifyPassword(PW, rows[0].password_hash)).toBe(true);
      expect(rows[0].password_hash).not.toBe(rows[1]?.password_hash); // salted per account
      expect((await c.query(`SELECT password_hash FROM app_user WHERE ad_username='demo.superadmin'`)).rows[0].password_hash).toBeNull();
      const audited = (await c.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='STAFF_PASSWORD_SET' AND metadata->>'reason'='demo_initialisation' AND metadata::text NOT LIKE $1`, [`%${PW}%`])).rows[0].n;
      expect(audited).toBeGreaterThanOrEqual(expected.length);
      expect(await initialiseDemoStaffPasswords(c, actor, PW)).toBe(1); // only the account excluded before; nobody else is touched again
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('enforces the password policy for every account before changing any', async () => {
    const c = await getPool().connect();
    await c.query('BEGIN');
    try {
      await expect(initialiseDemoStaffPasswords(c, actor, 'Short#1a')).rejects.toThrow(/password policy/);
      await expect(initialiseDemoStaffPasswords(c, actor, 'Demo.Superadmin#2026xyz')).rejects.toThrow(/password policy/); // contains a username
      expect((await c.query(`SELECT count(*)::int AS n FROM app_user WHERE is_demo AND password_hash IS NOT NULL`)).rows[0].n).toBe(0);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('is refused in production and with directory sign-in', async () => {
    setEnv({ APP_ENV: 'production' });
    await expect(initialiseDemoStaffPasswords(db(), actor, PW)).rejects.toThrow(/never set in production/);
    setEnv({ APP_ENV: saved.APP_ENV, STAFF_AUTH_MODE: 'directory' });
    await expect(initialiseDemoStaffPasswords(db(), actor, PW)).rejects.toThrow(/STAFF_AUTH_MODE=local/);
    setEnv({ STAFF_AUTH_MODE: 'local' });
  });

  it('a DEMO account signs in with the temporary password, enrols MFA, keeps its roles and is held to them', async () => {
    const username = `demo.t${tag}`;
    await newUser(username, { demo: true, roles: ['RM'] });
    const others = (await q<{ ad_username: string }>(db(), 'SELECT ad_username FROM app_user WHERE is_demo AND ad_username <> $1', [username])).map((r) => r.ad_username);
    expect(await initialiseDemoStaffPasswords(db(), actor, PW, { exclude: others })).toBe(1);

    expect((await new Client(app).post('/api/auth/staff/login', { username, password: `${PW}x` })).status).toBe(401);
    const { c, r, m } = await signIn(username, PW);
    expect(r.status).toBe(200);
    expect(r.body.data.mfa).toBe('ENROL'); // MFA is still required at first sign-in
    expect((await new Client(app).get('/api/auth/me')).status).toBe(401); // nothing before the authenticator
    expect(m!.status).toBe(200);
    const me = await c.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(JSON.stringify(me.body.data)).toContain('RM');
    expect((await c.get('/api/admin/users')).status).toBe(403);
    expect(await roles(username)).toEqual(['RM']);
    expect((await maybe<any>(db(), 'SELECT mfa_secret_enc FROM app_user WHERE ad_username=$1', [username])).mfa_secret_enc).toMatch(/^v1\./);
  });
});

describe('first-administrator bootstrap', () => {
  const username = `boot.${tag}`;

  it('does nothing unless configured, or with directory sign-in', async () => {
    setEnv({ BOOTSTRAP_ADMIN_USERNAME: undefined });
    expect((await bootstrapAdministrator()).status).toBe('NOT_CONFIGURED');
    setEnv({ BOOTSTRAP_ADMIN_USERNAME: username, STAFF_AUTH_MODE: 'directory' });
    expect((await bootstrapAdministrator()).status).toBe('SKIPPED');
    setEnv({ STAFF_AUTH_MODE: 'local' });
  });

  it('sends one activation link, never repeats it while live, and never reveals it', async () => {
    const uid = await newUser(username, { demo: false, roles: ['SUPER_ADMIN'] });
    const first = await bootstrapAdministrator();
    expect(first.status).toBe('COMPLETE');
    expect(first.detail).toMatch(/b•+@altbank\.demo/);
    expect(first.detail).not.toMatch(/token|set-password/);
    const again = await bootstrapAdministrator();
    expect(again.status).toBe('SKIPPED');
    expect((await q(db(), `SELECT 1 FROM staff_credential_token WHERE user_id=$1 AND purpose='ACTIVATE'`, [uid])).length).toBe(1);
    expect((await q(db(), `SELECT 1 FROM mock_outbox WHERE destination=$1`, [`${username}@altbank.demo`])).length).toBe(1);
  });

  it('the administrator sets their own password from the link, enrols MFA and can administer', async () => {
    const body = (await maybe<{ body: string }>(db(), 'SELECT body FROM mock_outbox WHERE destination=$1 ORDER BY id DESC LIMIT 1', [`${username}@altbank.demo`]))!.body;
    const token = /set-password\?token=([A-Za-z0-9_-]+)/.exec(body)![1]!;
    expect((await new Client(app).post('/api/auth/staff/password/set', { token, password: PW })).status).toBe(200);
    expect((await bootstrapAdministrator()).status).toBe('COMPLETE'); // password set; nothing more is sent
    expect((await q(db(), `SELECT 1 FROM mock_outbox WHERE destination=$1`, [`${username}@altbank.demo`])).length).toBe(1);
    const { c, m } = await signIn(username, PW);
    expect(m!.status).toBe(200);
    expect((await c.get('/api/admin/users')).status).toBe(200);
  });

  it('never adds roles to an existing account, nor creates one while an administrator can sign in', async () => {
    setEnv({ BOOTSTRAP_ADMIN_USERNAME: `demo.t${tag}` });
    const r = await bootstrapAdministrator();
    expect(r.status).toBe('FAILED');
    expect(r.detail).toMatch(/not an administrator/);
    expect(await roles(`demo.t${tag}`)).toEqual(['RM']);
    setEnv({ BOOTSTRAP_ADMIN_USERNAME: `nobody.${tag}`, BOOTSTRAP_ADMIN_EMAIL: `nobody.${tag}@altbank.demo`, BOOTSTRAP_ADMIN_NAME: 'Nobody' });
    expect((await bootstrapAdministrator()).status).toBe('SKIPPED'); // boot.<tag> is a usable administrator now
    expect(await maybe(db(), 'SELECT 1 FROM app_user WHERE ad_username=$1', [`nobody.${tag}`])).toBeUndefined();
    setEnv({ BOOTSTRAP_ADMIN_USERNAME: undefined, BOOTSTRAP_ADMIN_EMAIL: undefined, BOOTSTRAP_ADMIN_NAME: undefined });
  });
});

describe('start-up initialisation', () => {
  it('refuses DEMO data in production but still prepares the database', async () => {
    const lines: string[] = [];
    setEnv({ APP_ENV: 'production' });
    try {
      const r = await initialise({ seedDemo: true }, (l) => lines.push(l));
      expect(r.ok).toBe(true);
    } finally { setEnv({ APP_ENV: saved.APP_ENV }); }
    expect(lines.join('\n')).toMatch(/REFUSED/);
    expect(await maybe(db(), `SELECT status FROM initialisation_state WHERE stage='demo'`)).toEqual({ status: 'SKIPPED' });
  });
});
