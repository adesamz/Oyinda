import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { minimalPdf, parsePericulumCreditScore, periculumDate, periculumProcessing, periculumStatementKey, syntheticPericulumStatement, syntheticPericulumStatementPdf } from '../src/integrations/credit-intelligence.js';
import { scoreRetry } from '../src/modules/analysis/periculum-score-routes.js';
import { abcClient, completeAbcProfile, db, draftMurabaha, getApp, staffLogin, uploadAllRequired, type Client } from './helpers.js';

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
// Shape from Periculum "Generate Credit Score Response".
const score = { rulesScore: 405, baseScore: 300, calculatedScore: 705, didPass: null, passReasons: ['a', 'b', 'c'], failReasons: ['d'], type: 'POINTS' };
const ENABLED = {
  APP_ENV: 'staging', PERICULUM_STAGING_APPROVED: 'true',
  PERICULUM_CLIENT_ID: 'test-id', PERICULUM_CLIENT_SECRET: 'test-secret',
  PERICULUM_AUTH_URL: 'https://insightsb2b.auth-periculum.app/realms/prod/protocol/openid-connect/token',
  PERICULUM_BASE_URL: 'https://api.insights-periculum.io',
} as NodeJS.ProcessEnv;

describe('Periculum credit score contract', () => {
  it('builds a six-month synthetic business statement in the documented JSON format', () => {
    const s = syntheticPericulumStatement('2026-11-01');
    expect(s.transactions).toHaveLength(48);
    expect(s.transactions[0]).toMatchObject({ date: '6/2/2026', type: 'Credit' });
    expect(s.transactions.every((t) => ['Credit', 'Debit'].includes(t.type) && t.amount > 0)).toBe(true);
    expect(periculumDate('2026-01-09')).toBe('1/9/2026');
  });
  it('writes a valid minimal PDF and a synthetic statement PDF with no customer data', () => {
    const pdf = minimalPdf(['Hello (world)', 'Line two']);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.toString('latin1')).toMatch(/xref[\s\S]*trailer[\s\S]*%%EOF\n$/);
    const syn = syntheticPericulumStatementPdf('2026-11-01');
    expect(syn.transactionCount).toBe(48);
    expect(syn.pdf.toString('latin1')).toContain('SYNTHETIC TEST BANK');
    expect(syn.pdf.toString('latin1')).not.toMatch(/ABC Manufacturing/i);
  });
  it('maps Periculum processing statuses', () => {
    expect(periculumProcessing({ processingStatus: 'PROCESSED' }).state).toBe('PROCESSED');
    expect(periculumProcessing({ processingStatus: 'UPLOADED' }).state).toBe('PROCESSING');
    expect(periculumProcessing({ processingStatus: 'ALTERED' })).toEqual({ state: 'FAILED', status: 'ALTERED' });
    expect(periculumProcessing({ processingStatus: 'INSUFFIENT BALANCE' }).state).toBe('FAILED');
  });
  it('finds the statement key in object, nested or array replies', () => {
    expect(periculumStatementKey({ key: 5810, processingStatus: 'UPLOADED' })).toBe(5810);
    expect(periculumStatementKey({ data: { statementKey: '77' } })).toBe(77);
    expect(periculumStatementKey([{ Key: 9 }])).toBe(9);
    expect(periculumStatementKey({ message: 'ok' })).toBeNull();
  });
  it('parses the documented score reply (either letter case) and rejects malformed ones', () => {
    expect(parsePericulumCreditScore(score)).toMatchObject({ calculatedScore: 705, baseScore: 300, rulesScore: 405, passCount: 3, failCount: 1, didPass: null, decisionEligible: false });
    expect(parsePericulumCreditScore([{ CalculatedScore: 512, DidPass: true, PassReasons: [], FailReasons: [] }])).toMatchObject({ calculatedScore: 512, didPass: true });
    expect(() => parsePericulumCreditScore({ rulesScore: 1 })).toThrow(/calculated score/);
  });
});

describe('Periculum credit score routes', () => {
  let a: FastifyInstance, analyst: Client, abc: Client, facilityId: string;
  const saved = { ...process.env };
  beforeAll(async () => {
    a = await getApp();
    abc = await abcClient(a);
    await completeAbcProfile(abc, (await abc.get('/api/auth/me')).body.data.customer.id);
    facilityId = (await draftMurabaha(abc)).id;
    await uploadAllRequired(abc, facilityId);
    const cur = (await abc.get(`/api/facilities/${facilityId}`)).body.data.facility;
    await abc.post(`/api/facilities/${facilityId}/submit`, { rowVersion: cur.rowVersion, declaration: true });
    analyst = await staffLogin(a, 'demo.analyst');
    scoreRetry.delayMs = 0; scoreRetry.pollDelayMs = 0; scoreRetry.pollAttempts = 2;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of [...Object.keys(ENABLED), 'PERICULUM_REAL_STAGING_APPROVED']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  const syn = () => `/api/facilities/${facilityId}/periculum-credit-score/synthetic`;

  it('is not available to customers', async () => {
    expect([401, 403]).toContain((await abc.post(syn())).status);
  });
  it('is refused while Periculum is switched off, and nothing is sent', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const r = await analyst.post(syn());
    expect(r.status).toBe(422); expect(r.body.error.code).toBe('PERICULUM_DISABLED');
    expect(spy).not.toHaveBeenCalled();
  });
  it('runs the synthetic test: token, PDF upload, processing check, then credit score for the returned key', async () => {
    Object.assign(process.env, ENABLED);
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345', expires_in: 300 }))
      .mockResolvedValueOnce(json({ key: 5810, processingStatus: 'UPLOADED' }))
      .mockResolvedValueOnce(json({ key: 5810, processingStatus: 'PROCESSED' }))
      .mockResolvedValueOnce(json(score));
    const r = await analyst.post(syn());
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ status: 'COMPLETED', synthetic: true, statementKey: 5810, calculatedScore: 705, passCount: 3, failCount: 1, transactionCount: 48, decisionEligible: false });
    const [upUrl, upInit] = spy.mock.calls[1]!;
    expect(String(upUrl)).toBe('https://api.insights-periculum.io/statements');
    expect(upInit?.method).toBe('PUT');
    const form = upInit?.body as FormData;
    expect(form.get('statementType')).toBe('BUSINESS');
    expect(form.get('Password')).toBe('');
    const file = form.get('File') as File;
    expect(file.type).toBe('application/pdf');
    expect(Buffer.from(await file.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');
    expect(String(spy.mock.calls[2]![0])).toBe('https://api.insights-periculum.io/statements/5810');
    expect(String(spy.mock.calls[3]![0])).toBe('https://api.insights-periculum.io/creditscore/5810');
    const list = await analyst.get(`/api/facilities/${facilityId}/periculum-credit-scores`);
    expect(list.body.data.checks[0]).toMatchObject({ calculatedScore: 705, synthetic: true });
  });
  it('records Periculum’s refusal message (digits masked) when the upload is rejected', async () => {
    Object.assign(process.env, ENABLED);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345' }))
      .mockResolvedValueOnce(json({ message: 'Insufficient units for account 12345678' }, 400));
    const r = await analyst.post(syn());
    expect(r.body.data).toMatchObject({ status: 'FAILED', failedStep: 'ANALYTICS' });
    expect(r.body.data.errorCode).toBe('UPLOAD:HTTP 400: Insufficient units for account #');
  });
  it('reports a statement Periculum could not analyse (e.g. ALTERED)', async () => {
    Object.assign(process.env, ENABLED);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345', expires_in: 300 }))
      .mockResolvedValueOnce(json({ key: 5900 })).mockResolvedValueOnce(json({ key: 5900, processingStatus: 'ALTERED' }));
    const r = await analyst.post(syn());
    expect(r.body.data).toMatchObject({ status: 'FAILED', statementKey: 5900, errorCode: 'ANALYSIS:ALTERED' });
  });
  it('keeps the uploaded statement while still processing, and a retry completes it', async () => {
    Object.assign(process.env, ENABLED);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345', expires_in: 300 }))
      .mockResolvedValueOnce(json({ key: 6000 }))
      .mockResolvedValue(json({ key: 6000, processingStatus: 'PROCESSING' }));
    const r = await analyst.post(syn());
    expect(r.body.data).toMatchObject({ status: 'STATEMENT_ONLY', statementKey: 6000, failedStep: 'CREDIT_SCORE' });
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345', expires_in: 300 }))
      .mockResolvedValueOnce(json({ key: 6000, processingStatus: 'PROCESSED' })).mockResolvedValueOnce(json(score));
    const again = await analyst.post(`/api/facilities/${facilityId}/periculum-credit-score/${r.body.data.id}/retry`);
    expect(again.body.data).toMatchObject({ status: 'COMPLETED', statementKey: 6000, calculatedScore: 705 });
  });
  it('real scores need the real-data switch, the customer’s consent and validated statements', async () => {
    Object.assign(process.env, ENABLED);
    const spy = vi.spyOn(globalThis, 'fetch');
    const url = `/api/facilities/${facilityId}/periculum-credit-score`;
    expect((await analyst.post(url)).status).toBe(403);
    process.env.PERICULUM_REAL_STAGING_APPROVED = 'true';
    expect((await analyst.post(url)).body.error.code).toBe('PERICULUM_CONSENT');
    await abc.post(`/api/facilities/${facilityId}/periculum-consent`, { consent: true, authorityConfirmed: true, wordingVersion: 'PERICULUM_STATEMENT_V1' });
    expect((await analyst.post(url)).body.error.code).toBe('PERICULUM_STATEMENTS');
    expect(spy).not.toHaveBeenCalled();
  });
  it('keeps results immutable', async () => {
    await expect(db().query(`UPDATE periculum_credit_score_check SET calculated_score=999 WHERE facility_id=$1`, [facilityId])).rejects.toThrow();
  });
});
