import type { Db } from '../db/pool.js';
import { maybe, q } from '../db/pool.js';
import { env } from '../config/env.js';
import { SYSTEM, audit } from '../modules/audit/audit.js';
import { revokeAllFor } from '../modules/identity/session.js';
import { localStaffAuth } from '../modules/identity/staff-credentials.js';

/**
 * DEMO / NON-PRODUCTION business data, created by driving the real API in-process so every record
 * passes the same validation, workflow and audit rules as live usage.
 *
 *  - ABC Manufacturing Ltd (onboarded) with:
 *      Murabaha ₦150m — with Credit Analysis (Manufacturing is outside the HEART/E&S sectors)
 *      Ijarah ₦60m   — draft, partially completed by the customer
 *      APG ₦45m      — fully assessed; approved by the MD (₦45m + outstanding exposure); offer issued, awaiting the customer
 *  - Kano Agro-Allied Processing Ltd is left un-onboarded so the onboarding journey can be demonstrated.
 *
 * Built in stages recorded in initialisation_state, so an interrupted run resumes instead of being taken for a
 * finished one: the customer stage picks up an already onboarded customer, and each facility stage runs only if that
 * facility does not exist yet. A facility left half-way by an earlier failure is never modified or deleted: it is
 * reported as incomplete for review. Errors are reported as stage, HTTP status and error code only.
 */
export interface DemoSeedReport { complete: boolean; stages: { stage: string; status: 'COMPLETE' | 'FAILED' | 'SKIPPED'; detail?: string }[] }

const FACILITIES = [
  { stage: 'demo:murabaha', idem: 'demo-murabaha-150m', label: 'Murabaha ₦150m' },
  { stage: 'demo:ijarah', idem: 'demo-ijarah-60m', label: 'Ijarah ₦60m' },
  { stage: 'demo:apg', idem: 'demo-apg-45m', label: 'APG ₦45m' },
] as const;

/** A seed step failed. Carries only what is safe to log: the step, the HTTP status and the API's error code. */
export class SeedStepError extends Error {
  constructor(step: string, status?: number, code?: string) {
    super(`${step} failed${status ? `: HTTP ${status}` : ''}${code ? ` ${code}` : ''}`);
    this.name = 'SeedStepError';
  }
}

/** A safe one-line description of any error: never request bodies, tokens or stack traces. */
export function describeError(err: unknown): string {
  if (err instanceof SeedStepError) return err.message;
  const e = err as { code?: string; message?: string };
  if (e?.code && /^[A-Z0-9_]{3,40}$/.test(e.code)) return `database or network error ${e.code}`;
  const m = String(e?.message ?? err).split('\n')[0]!.replace(/postgres(ql)?:\/\/\S+/gi, '[connection string]').replace(/[A-Za-z0-9+/=_-]{32,}/g, '[redacted]');
  return m.slice(0, 200);
}

export async function recordStage(db: Db, stage: string, status: 'COMPLETE' | 'FAILED' | 'SKIPPED', detail?: string) {
  await q(db, `INSERT INTO initialisation_state(stage, status, detail) VALUES ($1,$2,$3)
    ON CONFLICT (stage) DO UPDATE SET status=EXCLUDED.status, detail=EXCLUDED.detail, attempts=initialisation_state.attempts+1, updated_at=now()`, [stage, status, detail?.slice(0, 500) ?? null]);
}

export async function seedDemoData(db: Db): Promise<DemoSeedReport> {
  if (env().APP_ENV === 'production') throw new Error('Demo data must never be loaded in production');
  const staffPassword = localStaffAuth() ? env().DEMO_STAFF_PASSWORD : process.env.MOCK_AD_DEMO_PASSWORD;
  if (!staffPassword) throw new Error(localStaffAuth() ? 'DEMO_STAFF_PASSWORD must be set to seed demo data with STAFF_AUTH_MODE=local' : 'MOCK_AD_DEMO_PASSWORD must be set to seed demo data');

  const report: DemoSeedReport = { complete: true, stages: [] };
  const done = async (stage: string, status: 'COMPLETE' | 'FAILED' | 'SKIPPED', detail?: string) => {
    await recordStage(db, stage, status, detail);
    report.stages.push({ stage, status, detail });
    if (status === 'FAILED') report.complete = false;
  };
  const state = new Map((await q<{ stage: string; status: string }>(db, `SELECT stage, status FROM initialisation_state WHERE stage LIKE 'demo:%'`)).map((r) => [r.stage, r.status]));
  const abcRow = await maybe<{ id: string }>(db, `SELECT id FROM customer WHERE legal_name='ABC Manufacturing Ltd'`);
  const existing = async (idem: string) => abcRow ? !!(await maybe(db, 'SELECT 1 FROM facility_request WHERE customer_id=$1 AND idempotency_key=$2', [abcRow.id, idem])) : false;

  // Databases seeded before stages were recorded: a finished demo has all three facilities.
  if (!state.size && abcRow && (await Promise.all(FACILITIES.map((f) => existing(f.idem)))).every(Boolean)) {
    for (const st of ['demo:customer', ...FACILITIES.map((f) => f.stage)]) await done(st, 'COMPLETE', 'present from an earlier seeding run');
    console.log('demo data already present');
    return report;
  }
  if (['demo:customer', ...FACILITIES.map((f) => f.stage)].every((st) => state.get(st) === 'COMPLETE')) {
    console.log('demo data already present');
    return report;
  }

  // The in-process demo driver signs in many DEMO staff from one address; lift the sign-in rate limit for this
  // non-production seeding run only (the API it builds below reads the limit at start-up).
  (env() as any).AUTH_RATE_LIMIT_PER_15MIN = Math.max(env().AUTH_RATE_LIMIT_PER_15MIN, 1000);
  const h = await import('../../test/helpers.js');
  const app = await h.getApp();
  const step = (m: string) => process.env.GZ_SEED_TRACE && console.log('seed:', m);
  const must = (r: any, label: string) => { step(label); if (r.status >= 300) throw new SeedStepError(label, r.status, r.body?.error?.code); return r; };

  // Staff sign in one at a time (a burst of parallel sign-ins exhausted a small connection pool before). Each sign-in
  // checks the response before using it. Accounts this run enrolled in MFA are handed back afterwards (below).
  const enrolledHere: string[] = [];
  const sessions = new Map<string, any>();
  const staff = async (u: string) => {
    if (sessions.has(u)) return sessions.get(u);
    const c = new h.Client(app);
    const r = await c.post('/api/auth/staff/login', { username: u, password: staffPassword });
    const mfa = r.body?.data?.mfa;
    if (r.status !== 200 || (mfa !== 'ENROL' && mfa !== 'VERIFY')) throw new SeedStepError(`staff sign-in for ${u}`, r.status, r.body?.error?.code);
    const { decryptField } = await import('../lib/crypto.js');
    const { hotp, totpStep } = await import('../modules/identity/totp.js');
    let secret: string;
    if (mfa === 'ENROL') { secret = r.body.data.enrolment?.secret; enrolledHere.push(u); }
    else {
      const row = await maybe<{ mfa_secret_enc: string | null }>(db, 'SELECT mfa_secret_enc FROM app_user WHERE ad_username=$1', [u]);
      if (!row?.mfa_secret_enc) throw new SeedStepError(`staff MFA for ${u} (account enrolled with an authenticator the seed does not hold)`);
      secret = decryptField(row.mfa_secret_enc);
    }
    if (!secret) throw new SeedStepError(`staff MFA enrolment for ${u}`, r.status);
    // DEMO seeding only: TOTP replay protection would reject a second sign-in within the same 30-second step.
    await q(db, 'UPDATE app_user SET mfa_last_step=NULL WHERE ad_username=$1', [u]);
    const m = await c.post('/api/auth/staff/mfa/verify', { code: hotp(secret, totpStep()) });
    if (m.status !== 200) throw new SeedStepError(`staff MFA for ${u}`, m.status, m.body?.error?.code);
    sessions.set(u, c);
    return c;
  };
  const S = (u: string) => staff(`demo.${u}`);

  let abc: any;
  let customerId = abcRow?.id ?? '';
  try {
    step('customer');
    await h.rewindOtpThrottle();
    abc = abcRow ? await h.customerLogin(app, h.ABC_EMAIL, h.ABC.phone) : await h.onboardCustomer(app, h.ABC.account, h.ABC_EMAIL, h.ABC.phone);
    customerId = (await abc.get('/api/auth/me')).body?.data?.customer?.id;
    if (!customerId) throw new SeedStepError('customer session');
    await h.completeAbcProfile(abc, customerId);
    await q(db, `INSERT INTO fx_rate(base_ccy, quote_ccy, rate, rate_date, source) VALUES ('USD','NGN',1520.50,'2025-10-31','CBN NAFEM closing (DEMO)') ON CONFLICT DO NOTHING`);
    await done('demo:customer', 'COMPLETE');
  } catch (err) {
    await done('demo:customer', 'FAILED', describeError(err));
    await releaseDemoEnrolments(db, enrolledHere);
    return report;
  }

  const submit = async (id: string) => { const cur = (await abc.get(`/api/facilities/${id}`)).body.data.facility; must(await abc.post(`/api/facilities/${id}/submit`, { rowVersion: cur.rowVersion, declaration: true }), 'submit'); };
  const verifyDocs = async (id: string) => { const rm = await S('rm'); for (const d of (await rm.get(`/api/facilities/${id}/documents`)).body.data.filter((x: any) => x.status === 'UPLOADED')) await rm.post(`/api/documents/${d.id}/review`, { decision: 'VERIFIED' }); };
  const scenarios: Record<string, (s: Record<string, any>) => Promise<void>> = {
    'demo:murabaha': async (s) => {
    // 1. Murabaha ₦150m — waiting with Credit Analysis
    const mur = await h.draftMurabaha(abc, { idem: 'demo-murabaha-150m' });
    await h.uploadAllRequired(abc, mur.id);
    await submit(mur.id);
    await verifyDocs(mur.id);
    must(await h.act(s.rm, mur.id, 'RM_REVIEW', 'RECOMMEND', { comment: 'Long-standing customer with strong account conduct; request is consistent with seasonal resin purchases.' }), 'rm');
    must(await h.act(s.bm, mur.id, 'BM_REVIEW', 'RECOMMEND', { comment: 'Concur with RM. Domiciliation of bottling receivables confirmed.' }), 'bm');
    must(await h.act(s.rbe, mur.id, 'RBE_REVIEW', 'RECOMMEND', { comment: 'Supported; within the region’s risk appetite for packaging manufacturers.' }), 'rbe');
    must(await h.act(s.dh, mur.id, 'DH_REVIEW', 'RECOMMEND', { comment: 'Supported for credit analysis.' }), 'dh');
    },
    'demo:ijarah': async () => {
    // 2. Ijarah ₦60m — draft in progress
    const ij = must(await abc.post('/api/facilities', { productCode: 'IJARAH', idempotencyKey: 'demo-ijarah-60m' }), 'ijarah');
    must(await abc.patch(`/api/facilities/${ij.body.data.id}`, { rowVersion: ij.body.data.rowVersion, step: 'DETAILS', completeStep: true, amountMinor: 60_000_000_00, tenorMonths: 36, purpose: 'Lease of ten delivery trucks to expand distribution in the South-West', paymentFrequency: 'MONTHLY', sourceOfPayment: 'Distribution revenue domiciled with Alternative Bank' }), 'ijarah details');
    },
    'demo:apg': async (s) => {
    // 3. APG ₦45m — fully assessed, approved by the MD, offer issued
    const apg = must(await abc.post('/api/facilities', { productCode: 'APG', idempotencyKey: 'demo-apg-45m' }), 'apg');
    const aid = apg.body.data.id;
    let rv = apg.body.data.rowVersion;
    rv = must(await abc.patch(`/api/facilities/${aid}`, { rowVersion: rv, step: 'DETAILS', completeStep: true, amountMinor: 45_000_000_00, tenorMonths: 12, purpose: 'Advance payment guarantee in favour of Lagos State Water Corporation for a bottling-line supply contract', paymentFrequency: 'BULLET' }), 'apg d').body.data.rowVersion;
    rv = must(await abc.patch(`/api/facilities/${aid}`, { rowVersion: rv, step: 'PRODUCT_INFO', completeStep: true, productFields: { beneficiary: 'Lagos State Water Corporation (DEMO)', contractReference: 'LSWC/PROC/2026/044', contractValueMinor: 150_000_000_00, expiryDate: '2027-11-30' } }), 'apg p').body.data.rowVersion;
    must(await abc.patch(`/api/facilities/${aid}`, { rowVersion: rv, step: 'SECURITY', completeStep: true, proposedSecurity: 'Counter-indemnity and 30% cash deposit under lien' }), 'apg s');
    await h.uploadAllRequired(abc, aid);
    await submit(aid);
    await verifyDocs(aid);
    must(await h.act(s.rm, aid, 'RM_REVIEW', 'RECOMMEND'), 'apg rm');
    for (const [u, k] of [['bm', 'BM_REVIEW'], ['rbe', 'RBE_REVIEW'], ['dh', 'DH_REVIEW']] as const) must(await h.act(s[u], aid, k, 'RECOMMEND'), `apg ${k}`);
    const t = (await q<any>(db, `SELECT id FROM workflow_task WHERE facility_id=$1 AND stage_key='CREDIT_ANALYSIS'`, [aid]))[0];
    await s.analyst.post(`/api/tasks/${t.id}/claim`);
    await h.performCreditAnalysis(s.analyst, aid, customerId, { rate: 2 });
    must(await h.act(s.analyst, aid, 'CREDIT_ANALYSIS', 'COMPLETE'), 'apg analysis');
    // ₦45m request + ₦210m outstanding (direct + CCF-weighted contingent) = ₦255m: HCR → CRO → Line ED → ED concurrence → MD (PRD grid, non-cash-backed contingent)
    for (const [u, k] of [['ctl', 'CTL_REVIEW'], ['ghcr', 'HCR'], ['cro', 'CRO'], ['ed', 'ED'], ['ed2', 'ED_CONCURRENCE']] as const) must(await h.act(s[u], aid, k, 'RECOMMEND'), k);
    must(await h.act(s.md, aid, 'MD', 'APPROVE', { comment: 'Approved. Contract award verified; cash cover and counter-indemnity adequate.', conditions: ['Lien on 30% cash deposit before issuance'] }), 'md');
    must(await s.creditops.post(`/api/facilities/${aid}/offer`), 'offer');
    const off = (await s.creditops.get(`/api/facilities/${aid}/offer`)).body.data.offers[0];
    must(await s.creditops2.post(`/api/offers/${off.id}/check`, { decision: 'ISSUE' }), 'check');
    must(await s.rm.post(`/api/offers/${off.id}/sign`, { kind: 'SIGN' }), 'sign');
    must(await s.rbe.post(`/api/offers/${off.id}/sign`, { kind: 'COUNTERSIGN' }), 'countersign');
      await h.drain(['termsheet.refresh']); // combined term sheets (normally produced by the worker)
    },
  };
  const NEEDS: Record<string, string[]> = {
    'demo:murabaha': ['rm', 'bm', 'rbe', 'dh'],
    'demo:ijarah': [],
    'demo:apg': ['rm', 'bm', 'rbe', 'dh', 'analyst', 'ctl', 'ghcr', 'cro', 'ed', 'ed2', 'md', 'creditops', 'creditops2'],
  };

  for (const f of FACILITIES) {
    if (state.get(f.stage) === 'COMPLETE') { report.stages.push({ stage: f.stage, status: 'COMPLETE', detail: 'already complete' }); continue; }
    if (await existing(f.idem)) {
      await done(f.stage, 'FAILED', `${f.label} was partly created by an earlier run and has been left untouched; review or remove it before seeding again`);
      continue;
    }
    try {
      const s: Record<string, any> = {};
      for (const u of NEEDS[f.stage]!) s[u] = await S(u);
      await scenarios[f.stage]!(s);
      await done(f.stage, 'COMPLETE');
    } catch (err) {
      await done(f.stage, 'FAILED', describeError(err));
    }
  }
  await releaseDemoEnrolments(db, enrolledHere);
  if (report.complete) console.log('DEMO data: ABC Manufacturing Ltd with Murabaha (in review), Ijarah (draft), APG (offer issued)');
  return report;
}

/**
 * The seed signs DEMO staff in with authenticator secrets only it holds. Afterwards those enrolments and sessions are
 * cleared again (audited), so the first person to sign in as that account enrols their own authenticator, as with any
 * new account. Only DEMO accounts, only outside production, and only enrolments this run created.
 */
async function releaseDemoEnrolments(db: Db, usernames: string[]) {
  if (!usernames.length || env().APP_ENV === 'production') return;
  const rows = await q<{ id: string; ad_username: string }>(db, `UPDATE app_user SET mfa_secret_enc=NULL, mfa_enrolled_at=NULL, mfa_pending_secret_enc=NULL, mfa_last_step=NULL
    WHERE is_demo AND ad_username = ANY($1) RETURNING id, ad_username`, [usernames]);
  for (const r of rows) {
    await revokeAllFor(db, 'STAFF', r.id, 'demo_seed_complete');
    await audit(db, { ...SYSTEM, label: 'DEMO seed' }, { action: 'DEMO_MFA_RELEASED', entityType: 'app_user', entityId: r.id, metadata: { reason: 'authenticator enrolled by the demo seed; the first sign-in enrols the tester\'s own' } });
  }
}
