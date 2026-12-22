import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  SEEDFI_PUBLISHED_SCORE_PERSONA_BVNS, parseSeedFiAffordability, parseSeedFiStatementAnalysis, stagingSeedFiAnalysisClient,
} from '../src/integrations/credit-intelligence.js';
import { abcClient, completeAbcProfile, db, draftMurabaha, getApp, staffLogin, uploadAllRequired, type Client } from './helpers.js';

// Response shapes copied from the SeedFi Loan Engine API documentation v2.0 (§4.2, §4.4).
const fullAnalysis = {
  analysis_id: 'd94ba4cd-062f-488b-ba7d-2f08b0566486', customer_id: 'user-seed-full-history-000000000001', provider: 'mono',
  total_income: 2400000.0, avg_total: 400000.0, max_total_income: 400000.0,
  risk: { unique_gambling_keywords: 0, gambling_keywords_found: [], gambling_transaction_count: 0, has_gambling_activity: false },
  period: { start: '2025-06-01', end: '2025-11-30', months: 6 }, status: 'completed', insufficient_history: false, message: null, version: 'v1',
};
const shortAnalysis = {
  analysis_id: '002ada9a-ae41-4c61-a0f0-4874ae130aba', total_income: 0, avg_total: 0, max_total_income: 0,
  risk: { has_gambling_activity: false, gambling_transaction_count: 0 }, period: { start: '2025-06-01', end: '2025-09-30', months: 4 },
  provider: 'mono', insufficient_history: true,
  message: 'We could not retrieve up to 6 months of bank statement history for this account (4 month(s) found).', version: 'v1',
};
const affordability = {
  assessment_id: 'a2e9828f-14c6-4daa-9e08-3b2c26611377', score: 84.25, decision: 'approve', dti: 0,
  repayment_capacity: 70000, suggested_loan_amount: 420000,
  explainability: { inputs: { monthly_income: 400000 } },
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const STAGING = { APP_ENV: 'staging', SEEDFI_STAGING_APPROVED: 'true', SEEDFI_API_KEY: 'synthetic-key' } as NodeJS.ProcessEnv;

describe('SeedFi statement analysis + affordability contract', () => {
  it('stays off unless staging, approval and key are all present, and refuses other hosts', () => {
    expect(stagingSeedFiAnalysisClient({ ...STAGING, APP_ENV: 'production' })).toBeNull();
    expect(stagingSeedFiAnalysisClient({ ...STAGING, SEEDFI_STAGING_APPROVED: 'false' })).toBeNull();
    expect(stagingSeedFiAnalysisClient({ ...STAGING, SEEDFI_API_KEY: '' })).toBeNull();
    expect(() => stagingSeedFiAnalysisClient({ ...STAGING, SEEDFI_BASE_URL: 'https://loanengine.theseedfi.com' })).toThrow(/approved/);
  });
  it('calls the documented paths with X-API-Key, query parameters and JSON body', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ provider: 'mono', transactions: [] }))
      .mockResolvedValueOnce(json(fullAnalysis)).mockResolvedValueOnce(json(affordability));
    const c = stagingSeedFiAnalysisClient(STAGING, t)!;
    const perm = { syntheticApproved: true, stagingApproved: true };
    const where = { provider: 'mono' as const, accountIdentifier: 'seed000000000000000000001', start: '2025-06-01', end: '2025-11-30', customerId: 'user-seed-full-history-000000000001' };
    await c.fetchStatement({ ...where, loanAppId: 'L1', organization: 'Credit360' }, perm);
    await c.analyzeStatement({ ...where, fullName: 'SEED USER FULL HISTORY' }, perm);
    await c.checkAffordability({ loanAppId: 'L1', customerId: where.customerId, analysisId: fullAnalysis.analysis_id, loanAmount: 450000, loanTermMonths: 12, interestRate: 15.5 }, perm);
    const [u1, i1] = t.mock.calls[0]!; const [u2, i2] = t.mock.calls[1]!; const [u3, i3] = t.mock.calls[2]!;
    const url1 = new URL(String(u1)), url2 = new URL(String(u2));
    expect(url1.origin + url1.pathname).toBe('https://stg-loan-engine.theseedfi.com/analysis/api/v1/bank-statements/fetch');
    expect(i1?.method).toBe('GET');
    expect(url1.searchParams.get('account_identifier')).toBe('seed000000000000000000001');
    expect(url2.pathname).toBe('/analysis/api/v1/bank-statements/analyze');
    expect(i2?.method).toBe('POST'); expect(i2?.body).toBeUndefined();
    expect(url2.searchParams.get('analysis_window_months')).toBe('6');
    expect(String(u3)).toBe('https://stg-loan-engine.theseedfi.com/analysis/api/v1/statement-analysis/affordability/check');
    expect(JSON.parse(String(i3?.body))).toMatchObject({ analysis_id: fullAnalysis.analysis_id, loan_amount: 450000, save: false, compat_mode: false });
    for (const i of [i1, i2, i3]) expect((i?.headers as Record<string, string>)['x-api-key']).toBe('synthetic-key');
  });
  it('sends nothing without synthetic and staging permission', async () => {
    const t = vi.fn<typeof fetch>();
    const c = stagingSeedFiAnalysisClient(STAGING, t)!;
    await expect(c.analyzeStatement({ provider: 'mono', accountIdentifier: 'x', start: '2025-01-01', end: '2025-06-30', customerId: 'c' },
      { syntheticApproved: false, stagingApproved: true })).rejects.toThrow(/synthetic/);
    expect(t).not.toHaveBeenCalled();
  });
  it('parses documented analysis and affordability responses, rejecting malformed ones', () => {
    expect(parseSeedFiStatementAnalysis(fullAnalysis)).toMatchObject({ averageMonthlyIncome: 400000, monthsFound: 6, insufficientHistory: false, decisionEligible: false });
    expect(parseSeedFiStatementAnalysis({ status: 200, data: shortAnalysis })).toMatchObject({ insufficientHistory: true, monthsFound: 4, averageMonthlyIncome: 0 });
    expect(parseSeedFiAffordability(affordability)).toMatchObject({ score: 84.25, decision: 'approve', suggestedLoanAmount: 420000, decisionEligible: false });
    expect(() => parseSeedFiStatementAnalysis({ avg_total: 1 })).toThrow(/analysis ID/);
    expect(() => parseSeedFiAffordability({ score: 140, decision: 'approve' })).toThrow(/valid score/);
    expect(() => parseSeedFiAffordability({ score: 80, decision: 'auto-approve' })).toThrow(/valid score/);
  });
  it('recognises the four SeedFi-published Seed Score personas', () => {
    for (const b of ['12345654321', '09876567890', '12345678901', '98765432109']) expect(SEEDFI_PUBLISHED_SCORE_PERSONA_BVNS.has(b)).toBe(true);
    expect(SEEDFI_PUBLISHED_SCORE_PERSONA_BVNS.has('22222222222')).toBe(false);
  });
});

describe('SeedFi affordability staging route', () => {
  let a: FastifyInstance, analyst: Client, facilityId: string;
  const saved = { ...process.env };
  beforeAll(async () => {
    a = await getApp();
    const abc = await abcClient(a);
    await completeAbcProfile(abc, (await abc.get('/api/auth/me')).body.data.customer.id);
    facilityId = (await draftMurabaha(abc)).id;
    await uploadAllRequired(abc, facilityId);
    const cur = (await abc.get(`/api/facilities/${facilityId}`)).body.data.facility;
    const sub = await abc.post(`/api/facilities/${facilityId}/submit`, { rowVersion: cur.rowVersion, declaration: true });
    if (sub.status !== 200) throw new Error('submit ' + JSON.stringify(sub.body));
    analyst = await staffLogin(a, 'demo.analyst');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of ['APP_ENV', 'SEEDFI_STAGING_APPROVED', 'SEEDFI_API_KEY']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  const enable = () => Object.assign(process.env, STAGING);
  const url = () => `/api/facilities/${facilityId}/seedfi-affordability-synthetic-check`;

  it('is refused while SeedFi is switched off, and nothing is sent', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const r = await analyst.post(url(), { persona: 'FULL_HISTORY' });
    expect(r.status).toBe(422); expect(r.body.error.code).toBe('SEEDFI_DISABLED');
    expect(spy).not.toHaveBeenCalled();
  });
  it('rejects unknown personas or extra fields such as a real account', async () => {
    enable();
    const spy = vi.spyOn(globalThis, 'fetch');
    expect((await analyst.post(url(), { persona: 'REAL_CUSTOMER' })).status).toBe(400);
    expect((await analyst.post(url(), { persona: 'FULL_HISTORY', accountIdentifier: '0123456789' })).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });
  it('runs fetch, analysis and affordability for test customer A and records an advisory result', async () => {
    enable();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ provider: 'mono', transactions: [] }))
      .mockResolvedValueOnce(json(fullAnalysis)).mockResolvedValueOnce(json(affordability));
    const r = await analyst.post(url(), { persona: 'FULL_HISTORY', loanAmount: 450000, loanTermMonths: 12, interestRate: 15.5 });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ status: 'COMPLETED', synthetic: true, decisionEligible: false, affordability: { score: 84.25, decision: 'approve' } });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(new URL(String(spy.mock.calls[0]![0])).searchParams.get('customer_id')).toBe('user-seed-full-history-000000000001');
    const list = await analyst.get(`/api/facilities/${facilityId}/seedfi-affordability-checks`);
    expect(list.body.data[0]).toMatchObject({ persona: 'FULL_HISTORY', status: 'COMPLETED', affordabilityScore: 84.25, averageMonthlyIncome: 400000, suggestedLoanAmount: 420000 });
  });
  it('records insufficient history for test customer B without calling affordability', async () => {
    enable();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ provider: 'mono', transactions: [] })).mockResolvedValueOnce(json(shortAnalysis));
    const r = await analyst.post(url(), { persona: 'SHORT_HISTORY' });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ status: 'INSUFFICIENT_HISTORY', affordability: null });
    expect(spy).toHaveBeenCalledTimes(2);
  });
  it('records a failure without leaking provider details when SeedFi errors', async () => {
    enable();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('internal provider diagnostic', { status: 401 }));
    const r = await analyst.post(url(), { persona: 'FULL_HISTORY' });
    expect(r.status).toBe(422); expect(r.body.error.code).toBe('SEEDFI_UNAVAILABLE');
    expect(JSON.stringify(r.body)).not.toContain('diagnostic');
    expect(JSON.stringify(r.body)).not.toContain('synthetic-key');
    const row = await db().query(`SELECT status, error_code FROM seedfi_affordability_check WHERE facility_id=$1 ORDER BY created_at DESC LIMIT 1`, [facilityId]);
    expect(row.rows[0]).toMatchObject({ status: 'FAILED', error_code: 'SEEDFI_FETCH_FAILED' });
  });
  it('keeps results immutable', async () => {
    await expect(db().query(`UPDATE seedfi_affordability_check SET affordability_score=99 WHERE facility_id=$1`, [facilityId])).rejects.toThrow();
  });
  it('is not available to customers', async () => {
    const abc = await abcClient(a);
    enable();
    expect([401, 403]).toContain((await abc.post(url(), { persona: 'FULL_HISTORY' })).status);
  });
});
