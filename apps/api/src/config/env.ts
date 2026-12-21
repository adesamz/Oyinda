import { z } from 'zod';

const integrationMode = z.enum(['mock', 'live']);

const schema = z.object({
  APP_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z.string().min(1),
  /** CA certificate (PEM, or the PEM base64-encoded) that the database server certificate must chain to. When set,
   *  the connection is TLS with full certificate verification, whatever sslmode the URL carries. Supabase: Project
   *  Settings → Database → SSL Configuration → Download certificate. */
  DATABASE_SSL_CA: z.string().optional(),
  /** Connections per process. Keep the total across all processes inside the database's or pooler's limit. Default:
   *  5 behind Supabase's pooler (whose small plans allow about 15 client connections), otherwise 20. */
  DATABASE_POOL_MAX: z.coerce.number().int().positive().optional(),
  WEB_ORIGIN: z.string().url().default('http://localhost:5173'),
  /** 32-byte base64 key used for keyed hashing (OTP, lookup hashes, CSRF). Supplied by the secrets manager. */
  HMAC_KEY: z.string().min(40),
  /** 32-byte base64 master key for the local KMS adapter. In production a real KMS/HSM adapter is used instead. */
  DATA_KEY: z.string().min(40),
  DATA_KEY_ID: z.string().default('local-v1'),
  STORAGE_DIR: z.string().default('./storage'),
  /** Where encrypted document objects are kept: `local` (STORAGE_DIR on disk) or `supabase` (a private Supabase
   *  Storage bucket). Objects are encrypted before they leave the API either way. */
  STORAGE_BACKEND: z.enum(['local', 'supabase']).default('local'),
  SUPABASE_URL: z.string().url().optional(),
  /** Server-side only. Never sent to the browser. */
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20).optional(),
  SUPABASE_STORAGE_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9_-]{2,62}$/).default('credit360-documents'),
  COOKIE_SECURE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  SESSION_IDLE_MINUTES: z.coerce.number().int().positive().default(15),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().positive().default(8),
  /** One live session per user (SWR control 22; PRD single admin session). */
  SINGLE_SESSION: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  AUTH_RATE_LIMIT_PER_15MIN: z.coerce.number().int().positive().default(10),
  /** Ceiling per client IP. Generous: branch and head-office staff often share one egress IP. */
  IP_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(3000),
  /** Per signed-in user (staff or customer user), independent of IP. */
  USER_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(600),
  OTP_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(20),
  TRUST_PROXY: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  CBA_MODE: integrationMode.default('mock'),
  IDENTITY_MODE: integrationMode.default('mock'),
  MESSAGING_MODE: integrationMode.default('mock'),
  /** Demo-only Twilio SMS option. Email continues through mock_outbox. */
  DEMO_SMS_PROVIDER: z.enum(['mock', 'twilio']).default('mock'),
  TWILIO_ACCOUNT_SID: z.string().regex(/^AC[0-9a-f]{32}$/i).optional(),
  TWILIO_AUTH_TOKEN: z.string().min(20).optional(),
  TWILIO_FROM_NUMBER: z.string().regex(/^\+[1-9]\d{5,14}$/).optional(),
  TWILIO_MESSAGING_SERVICE_SID: z.string().regex(/^MG[0-9a-f]{32}$/i).optional(),
  TWILIO_TEST_RECIPIENT: z.string().regex(/^(?:0[789][01]\d{8}|\+234[789][01]\d{8})$/).optional(),
  AD_MODE: integrationMode.default('mock'),
  BUREAU_MODE: integrationMode.default('mock'),
  RARORAC_MODE: integrationMode.default('mock'),
  AV_MODE: integrationMode.default('mock'),
  AI_MODE: z.enum(['off', 'local', 'private-endpoint']).default('local'),
  AI_ENDPOINT_URL: z.string().url().optional(),
  AI_ENDPOINT_HOST_ALLOWLIST: z.string().default(''),
  CLAMD_HOST: z.string().optional(),
  CLAMD_PORT: z.coerce.number().int().optional(),
  LDAP_URL: z.string().optional(),
  /** Staff sign-in: `directory` (Active Directory + MFA, the target state) or `local` (interim Credit360 password + MFA). */
  STAFF_AUTH_MODE: z.enum(['directory', 'local']).default('directory'),
  /** Required to run `local` staff sign-in in production: reference of the Information Security approval / waiver. */
  STAFF_LOCAL_AUTH_APPROVAL_REF: z.string().trim().min(3).optional(),
  /** Interim staff sign-in only: the first administrator. At start-up, while that account has never set a password,
   *  a single-use activation link is sent to its work e-mail. If no administrator can sign in yet and the account does
   *  not exist, it is created with BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_NAME (break-glass, audited). */
  BOOTSTRAP_ADMIN_USERNAME: z.string().trim().regex(/^[A-Za-z0-9._-]{2,100}$/).optional(),
  BOOTSTRAP_ADMIN_EMAIL: z.string().trim().email().optional(),
  BOOTSTRAP_ADMIN_NAME: z.string().trim().min(2).max(120).optional(),
  /** NON-PRODUCTION, interim staff sign-in only: temporary password given to DEMO staff accounts that have never set
   *  one. Generated per deployment and held only in the secrets store; stored in the database as a hash. */
  DEMO_STAFF_PASSWORD: z.string().min(14).max(128).optional(),
  ALLOW_MOCK_IN_PRODUCTION: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

export type Env = z.infer<typeof schema> & { DATABASE_POOL_MAX: number };

let cached: Env | undefined;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const env = parsed.data as typeof parsed.data & { DATABASE_POOL_MAX: number };
  env.DATABASE_POOL_MAX ??= /\.pooler\.supabase\.com(:|\/|$)/.test(env.DATABASE_URL) ? 5 : 20;
  // A built container (NODE_ENV=production) must say what it is and where it is served from: silently falling back to
  // development defaults has already hidden a missing setting once.
  if (source.NODE_ENV === 'production') {
    const unset = (['APP_ENV', 'WEB_ORIGIN'] as const).filter((k) => !source[k]);
    if (unset.length) throw new Error(`Invalid configuration: ${unset.join(', ')} must be set explicitly in a deployed container`);
  }
  // An isolated public demo must never connect to production, even after a deploy-time typo.
  // The ref is required explicitly on the demo service. No fallback to an existing database.
  if (source.DEMO_ISOLATION_REQUIRED === 'true') {
    const kind = source.DEMO_DATABASE_PROVIDER ?? 'supabase';
    if (env.APP_ENV !== 'staging' || source.SEED_DEMO_DATA !== 'true') {
      throw new Error('DEMO isolation: APP_ENV=staging and SEED_DEMO_DATA=true are required');
    }
    const url = new URL(env.DATABASE_URL);
    if (kind === 'render') {
      // Pin BOTH the host identity and the database/user to the dedicated free Render instance.
      // A mere hostname suffix such as render.com is not sufficient isolation.
      const dbId = source.DEMO_RENDER_DATABASE_ID?.trim() ?? '';
      if (!/^dpg-[a-z0-9-]+$/.test(dbId) || dbId === 'dpg-') {
        throw new Error('DEMO isolation: DEMO_RENDER_DATABASE_ID is required');
      }
      if (url.hostname !== dbId && url.hostname !== `${dbId}.frankfurt-postgres.render.com` &&
          url.hostname !== `${dbId}.frankfurt-postgres.render.com.`) {
        throw new Error('DEMO isolation: DATABASE_URL host does not match the dedicated Render Postgres instance');
      }
      if (url.pathname !== '/credit360_demo_db' || decodeURIComponent(url.username) !== 'credit360_demo_db_user') {
        throw new Error('DEMO isolation: Render database name and user must match the demo-only account');
      }
      if (env.SUPABASE_URL || env.SUPABASE_SERVICE_ROLE_KEY) {
        throw new Error('DEMO isolation: production Supabase storage credentials are forbidden');
      }
    } else if (kind === 'supabase') {
      const ref = source.DEMO_DATABASE_PROJECT_REF?.trim() ?? '';
      if (!/^[a-z0-9]{20}$/.test(ref)) {
        throw new Error('DEMO isolation: DEMO_DATABASE_PROJECT_REF must identify a separate Supabase project');
      }
      if (ref === 'buhofufmmhzpkpajxvwr') {
        throw new Error('DEMO isolation: the existing Credit360 production database must not be used');
      }
      const direct = url.hostname === `db.${ref}.supabase.co`;
      const pooler = url.hostname.endsWith('.pooler.supabase.com') && url.username === `postgres.${ref}`;
      if (!direct && !pooler) {
        throw new Error('DEMO isolation: DATABASE_URL is not connected to the expected staging database');
      }
      if (env.SUPABASE_URL && new URL(env.SUPABASE_URL).origin !== `https://${ref}.supabase.co`) {
        throw new Error('DEMO isolation: SUPABASE_URL does not match the staging database');
      }
    } else {
      throw new Error('DEMO isolation: unsupported database provider');
    }
  }
  if (env.APP_ENV === 'production' && env.DEMO_STAFF_PASSWORD) throw new Error('DEMO_STAFF_PASSWORD must not be set in production');
  if (env.DEMO_SMS_PROVIDER === 'twilio') {
    if (env.APP_ENV === 'production') throw new Error('Demo Twilio SMS transport must never be enabled in production');
    if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_TEST_RECIPIENT || !(env.TWILIO_FROM_NUMBER || env.TWILIO_MESSAGING_SERVICE_SID)) {
      throw new Error('Twilio demo requires account SID, auth token, a verified sender and an allowlisted test recipient');
    }
  }
  if (env.STORAGE_BACKEND === 'supabase' && (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)) {
    throw new Error('STORAGE_BACKEND=supabase requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  }
  if (env.APP_ENV === 'production') {
    // With interim local staff sign-in the directory adapter is not used for authentication, so a mock AD_MODE is not a risk.
    const mocks = (['CBA_MODE', 'IDENTITY_MODE', 'MESSAGING_MODE', 'AD_MODE', 'BUREAU_MODE', 'RARORAC_MODE', 'AV_MODE'] as const).filter(
      (k) => env[k] === 'mock' && !(k === 'AD_MODE' && env.STAFF_AUTH_MODE === 'local'),
    );
    if (env.STAFF_AUTH_MODE === 'local' && !env.STAFF_LOCAL_AUTH_APPROVAL_REF) {
      throw new Error('STAFF_AUTH_MODE=local in production requires STAFF_LOCAL_AUTH_APPROVAL_REF (the Information Security approval reference)');
    }
    if (mocks.length && !env.ALLOW_MOCK_IN_PRODUCTION) {
      throw new Error(`Refusing to start in production with mock integrations: ${mocks.join(', ')}`);
    }
    if (!env.COOKIE_SECURE) throw new Error('COOKIE_SECURE must be true in production');
  }
  return env;
}

export function env(): Env {
  cached ??= loadEnv();
  return cached;
}

export function setEnvForTests(e: Env): void {
  cached = e;
}

export function integrationModes(e: Env = env()) {
  return {
    cba: e.CBA_MODE,
    identity: e.IDENTITY_MODE,
    messaging: e.MESSAGING_MODE,
    activeDirectory: e.AD_MODE,
    bureau: e.BUREAU_MODE,
    rarorac: e.RARORAC_MODE,
    antivirus: e.AV_MODE,
    ai: e.AI_MODE,
  };
}
