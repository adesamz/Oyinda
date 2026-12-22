import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool, maybe, one, q } from '../../db/pool.js';
import { actorOf, ok, parse, requireAnyPerm, requireCustomerRight, requireStaff } from '../../http/context.js';
import { loadFacility } from '../facilities/access.js';
import { audit } from '../audit/audit.js';
import { forbidden, unprocessable } from '../../lib/errors.js';
import {
  SEEDFI_STATEMENT_PERSONAS, parseSeedFiAffordability, parseSeedFiStatementAnalysis, stagingSeedFiAnalysisClient,
} from '../../integrations/credit-intelligence.js';

const Consent = z.object({
  consent: z.literal(true), authorityConfirmed: z.literal(true), wordingVersion: z.literal('SEEDFI_STATEMENT_V1'),
}).strict();
const RealBody = z.object({
  loanAmount: z.number().positive().max(1e12).optional(),
  loanTermMonths: z.number().int().min(1).max(360).optional(),
  interestRate: z.number().min(0).max(100),
}).strict();
/** The last six complete calendar months (SeedFi analyses a 6-month window). */
export function lastSixMonths(now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 5, 1));
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}
const realEnabled = () => process.env.APP_ENV === 'staging' && process.env.SEEDFI_REAL_STAGING_APPROVED === 'true';

const Body = z.object({
  persona: z.enum(['FULL_HISTORY', 'SHORT_HISTORY']),
  loanAmount: z.number().positive().max(1e12).default(450000),
  loanTermMonths: z.number().int().min(1).max(360).default(12),
  interestRate: z.number().min(0).max(100).default(15.5),
}).strict();

/**
 * SeedFi bank-statement analysis + affordability, staging only. Only SeedFi's own published
 * test customers are sent; no Credit360 applicant data leaves the system. Results are advisory
 * and never feed an approval, a bureau prerequisite or Credit360's own statement analysis.
 */
export async function seedFiAffordabilityRoutes(app: FastifyInstance) {
  const db = getPool();

  app.post('/api/facilities/:id/seedfi-affordability-synthetic-check', async (req, reply) => {
    requireStaff(req, 'financials.validate');
    const { id } = parse(z.object({ id: z.uuid() }), req.params);
    const body = parse(Body, req.body ?? {});
    const facility = await loadFacility(db, req, id);
    const client = stagingSeedFiAnalysisClient();
    if (!client) throw unprocessable('SEEDFI_DISABLED', 'SeedFi staging checks are not enabled.');
    const persona = SEEDFI_STATEMENT_PERSONAS[body.persona];
    const permission = { syntheticApproved: true, stagingApproved: true };
    const actor = actorOf(req);
    const loanAppId = `credit360-synthetic-${facility.id.slice(0, 8)}-${Date.now().toString(36)}`;
    const insert = (v: Record<string, unknown>) => one<any>(db,
      `INSERT INTO seedfi_affordability_check(facility_id,customer_id,persona,status,analysis_id,average_monthly_income,months_found,
         has_gambling_activity,loan_amount,loan_term_months,interest_rate,affordability_score,affordability_decision,dti,
         repayment_capacity,suggested_loan_amount,provider_message,error_code,requested_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id, created_at`,
      [facility.id, facility.customer_id, body.persona, v.status, v.analysisId ?? null, v.avg ?? null, v.months ?? null,
        v.gambling ?? null, body.loanAmount, body.loanTermMonths, body.interestRate, v.score ?? null, v.decision ?? null,
        v.dti ?? null, v.capacity ?? null, v.suggested ?? null, v.message ?? null, v.errorCode ?? null, actor.id]);
    const fail = async (step: string) => {
      const row = await insert({ status: 'FAILED', errorCode: `SEEDFI_${step}_FAILED` });
      await audit(db, actor, { action: 'SEEDFI_AFFORDABILITY_TEST_FAILED', entityType: 'seedfi_affordability_check', entityId: row.id,
        facilityId: facility.id, customerId: facility.customer_id, outcome: 'FAILURE', metadata: { source: 'SEEDFI_STAGING_SYNTHETIC', step } });
      return unprocessable('SEEDFI_UNAVAILABLE', `The SeedFi staging ${step.toLowerCase()} step failed. Nothing was applied to the application.`);
    };

    const where = { provider: 'mono' as const, accountIdentifier: persona.accountIdentifier, start: persona.start, end: persona.end, customerId: persona.customerId };
    try { await client.fetchStatement({ ...where, loanAppId, organization: 'Credit360' }, permission); } catch { throw await fail('FETCH'); }
    let analysis;
    try { analysis = parseSeedFiStatementAnalysis(await client.analyzeStatement({ ...where, fullName: persona.fullName, windowMonths: 6 }, permission)); }
    catch { throw await fail('ANALYSIS'); }

    const base = { analysisId: analysis.analysisId, avg: analysis.averageMonthlyIncome, months: analysis.monthsFound,
      gambling: analysis.hasGamblingActivity, message: analysis.message };
    // SeedFi documents a 400 from affordability when history is insufficient; record the analysis outcome instead.
    if (analysis.insufficientHistory || analysis.averageMonthlyIncome <= 0) {
      const row = await insert({ ...base, status: 'INSUFFICIENT_HISTORY' });
      await audit(db, actor, { action: 'SEEDFI_AFFORDABILITY_TEST_COMPLETED', entityType: 'seedfi_affordability_check', entityId: row.id,
        facilityId: facility.id, customerId: facility.customer_id, metadata: { source: 'SEEDFI_STAGING_SYNTHETIC', status: 'INSUFFICIENT_HISTORY', decisionEligible: false } });
      return ok(reply, { id: row.id, status: 'INSUFFICIENT_HISTORY', synthetic: true, persona: body.persona, analysis, affordability: null, decisionEligible: false }, 201);
    }
    let affordability;
    try {
      affordability = parseSeedFiAffordability(await client.checkAffordability({ loanAppId, customerId: persona.customerId, analysisId: analysis.analysisId,
        loanAmount: body.loanAmount, loanTermMonths: body.loanTermMonths, interestRate: body.interestRate }, permission));
    } catch { throw await fail('AFFORDABILITY'); }
    const row = await insert({ ...base, status: 'COMPLETED', score: affordability.score, decision: affordability.decision,
      dti: affordability.dti, capacity: affordability.repaymentCapacity, suggested: affordability.suggestedLoanAmount });
    await audit(db, actor, { action: 'SEEDFI_AFFORDABILITY_TEST_COMPLETED', entityType: 'seedfi_affordability_check', entityId: row.id,
      facilityId: facility.id, customerId: facility.customer_id, metadata: { source: 'SEEDFI_STAGING_SYNTHETIC', status: 'COMPLETED', decisionEligible: false } });
    return ok(reply, { id: row.id, status: 'COMPLETED', synthetic: true, persona: body.persona, analysis, affordability, decisionEligible: false }, 201);
  });

  app.get('/api/facilities/:id/seedfi-affordability-checks', async (req, reply) => {
    requireAnyPerm(req, ['bureau.request', 'financials.validate', 'risk.assess']);
    const { id } = parse(z.object({ id: z.uuid() }), req.params);
    const facility = await loadFacility(db, req, id);
    const r = await db.query(
      `SELECT id, synthetic, persona, statement_provider, account_last4, period_start, period_end, status, average_monthly_income, months_found, has_gambling_activity, loan_amount, loan_term_months,
              interest_rate, affordability_score, affordability_decision, dti, repayment_capacity, suggested_loan_amount,
              provider_message, error_code, created_at
       FROM seedfi_affordability_check WHERE facility_id=$1 ORDER BY created_at DESC LIMIT 20`, [facility.id]);
    const n = (v: unknown) => v === null || v === undefined ? null : Number(v);
    return ok(reply, r.rows.map((x: any) => ({
      id: x.id, synthetic: x.synthetic, persona: x.persona, status: x.status,
      statementProvider: x.statement_provider, accountLast4: x.account_last4,
      periodStart: x.period_start ? new Date(x.period_start).toISOString().slice(0, 10) : null,
      periodEnd: x.period_end ? new Date(x.period_end).toISOString().slice(0, 10) : null,
      averageMonthlyIncome: n(x.average_monthly_income), monthsFound: x.months_found, hasGamblingActivity: x.has_gambling_activity,
      loanAmount: n(x.loan_amount), loanTermMonths: x.loan_term_months, interestRate: n(x.interest_rate),
      affordabilityScore: n(x.affordability_score), affordabilityDecision: x.affordability_decision, dti: n(x.dti),
      repaymentCapacity: n(x.repayment_capacity), suggestedLoanAmount: n(x.suggested_loan_amount),
      providerMessage: x.provider_message, errorCode: x.error_code, createdAt: x.created_at, decisionEligible: false,
    })));
  });
  // ---- Real customers: SeedFi "sterling" provider with the customer's Alternative Bank account ----

  // The business authorises SeedFi to retrieve and analyse its Alternative Bank statement for this application.
  app.post('/api/facilities/:id/seedfi-statement-consent', async (req, reply) => {
    const customer = requireCustomerRight(req, 'SUBMIT_REQUESTS');
    const f = await loadFacility(db, req, parse(z.object({ id: z.uuid() }), req.params).id);
    parse(Consent, req.body);
    const row = await one<any>(db,
      `INSERT INTO seedfi_statement_consent(facility_id,customer_id,wording_version,given_by,authority_confirmed)
       VALUES($1,$2,'SEEDFI_STATEMENT_V1',$3,true) RETURNING id,created_at`, [f.id, f.customer_id, customer.userId]);
    await audit(db, actorOf(req), { action: 'SEEDFI_STATEMENT_CONSENT_RECORDED', entityType: 'seedfi_statement_consent',
      entityId: row.id, facilityId: f.id, customerId: f.customer_id, metadata: { wordingVersion: 'SEEDFI_STATEMENT_V1' } });
    return ok(reply, { consentId: row.id, recordedAt: row.created_at }, 201);
  });

  app.post('/api/facilities/:id/seedfi-statement-consent/revoke', async (req, reply) => {
    requireCustomerRight(req, 'SUBMIT_REQUESTS');
    const f = await loadFacility(db, req, parse(z.object({ id: z.uuid() }), req.params).id);
    const revoked = await q(db, `UPDATE seedfi_statement_consent SET revoked_at=now()
      WHERE facility_id=$1 AND customer_id=$2 AND revoked_at IS NULL RETURNING id`, [f.id, f.customer_id]);
    await audit(db, actorOf(req), { action: 'SEEDFI_STATEMENT_CONSENT_REVOKED', entityType: 'seedfi_statement_consent',
      facilityId: f.id, customerId: f.customer_id, metadata: { count: revoked.length } });
    return ok(reply, { revoked: revoked.length });
  });

  app.get('/api/facilities/:id/seedfi-statement-status', async (req, reply) => {
    const auth = req.auth;
    if (auth?.subjectType === 'CUSTOMER') requireCustomerRight(req, 'SUBMIT_REQUESTS'); else requireStaff(req, 'financials.validate');
    const f = await loadFacility(db, req, parse(z.object({ id: z.uuid() }), req.params).id);
    const active = await maybe<any>(db, `SELECT created_at FROM seedfi_statement_consent
      WHERE facility_id=$1 AND customer_id=$2 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`, [f.id, f.customer_id]);
    const acct = await maybe<any>(db, `SELECT account_number FROM customer_account WHERE customer_id=$1 AND currency='NGN' ORDER BY is_primary DESC, created_at LIMIT 1`, [f.customer_id]);
    return ok(reply, {
      consentRecorded: !!active, consentRecordedAt: active?.created_at ?? null,
      accountLast4: acct ? String(acct.account_number).slice(-4) : null,
      realChecksApproved: realEnabled(), stagingConfigured: !!stagingSeedFiAnalysisClient(),
      period: lastSixMonths(),
      defaults: { loanAmount: f.amount_minor ? Number(f.amount_minor) / 100 : null, loanTermMonths: f.tenor_months ?? null },
    });
  });

  app.post('/api/facilities/:id/seedfi-affordability-checks', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (req, reply) => {
    const staff = requireStaff(req, 'financials.validate');
    const f = await loadFacility(db, req, parse(z.object({ id: z.uuid() }), req.params).id);
    const body = parse(RealBody, req.body ?? {});
    if (!realEnabled()) throw forbidden('SeedFi checks on real customers are not approved in this environment.');
    const client = stagingSeedFiAnalysisClient();
    if (!client) throw unprocessable('SEEDFI_DISABLED', 'SeedFi staging access is not configured.');
    const consent = await maybe<any>(db, `SELECT id FROM seedfi_statement_consent
      WHERE facility_id=$1 AND customer_id=$2 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`, [f.id, f.customer_id]);
    if (!consent) throw unprocessable('SEEDFI_CONSENT', 'The customer must first give permission for SeedFi statement analysis.');
    const loanAmount = body.loanAmount ?? (f.amount_minor ? Number(f.amount_minor) / 100 : null);
    const loanTermMonths = body.loanTermMonths ?? f.tenor_months ?? null;
    if (!loanAmount || !loanTermMonths) throw unprocessable('SEEDFI_LOAN_TERMS', 'A loan amount and tenor are required.');
    const recent = await maybe(db, `SELECT 1 FROM seedfi_affordability_check WHERE facility_id=$1 AND synthetic=false
      AND status IN ('COMPLETED','INSUFFICIENT_HISTORY') AND created_at > now() - interval '24 hours'`, [f.id]);
    if (recent) throw unprocessable('SEEDFI_REPEAT', 'A SeedFi result already exists for this application in the past 24 hours.');
    const acct = await maybe<any>(db, `SELECT account_number FROM customer_account WHERE customer_id=$1 AND currency='NGN' ORDER BY is_primary DESC, created_at LIMIT 1`, [f.customer_id]);
    const account = String(acct?.account_number ?? '');
    if (!/^\d{10}$/.test(account)) throw unprocessable('SEEDFI_ACCOUNT', 'The customer has no valid Alternative Bank account number.');
    const period = lastSixMonths();
    // Pseudonymous identifiers: SeedFi receives no name, BVN or Credit360 reference beyond these IDs.
    const providerCustomerId = `credit360-${f.customer_id}`;
    const loanAppId = `credit360-${f.id}`;
    const permission = { syntheticApproved: false, consentRecorded: true, stagingApproved: true };
    const actor = actorOf(req);
    const insert = (v: Record<string, unknown>) => one<any>(db,
      `INSERT INTO seedfi_affordability_check(facility_id,customer_id,synthetic,persona,consent_id,statement_provider,account_last4,
         period_start,period_end,status,analysis_id,average_monthly_income,months_found,has_gambling_activity,loan_amount,
         loan_term_months,interest_rate,affordability_score,affordability_decision,dti,repayment_capacity,suggested_loan_amount,
         provider_message,error_code,requested_by)
       VALUES($1,$2,false,NULL,$3,'sterling',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id`,
      [f.id, f.customer_id, consent.id, account.slice(-4), period.start, period.end, v.status, v.analysisId ?? null, v.avg ?? null,
        v.months ?? null, v.gambling ?? null, loanAmount, loanTermMonths, body.interestRate, v.score ?? null, v.decision ?? null,
        v.dti ?? null, v.capacity ?? null, v.suggested ?? null, v.message ?? null, v.errorCode ?? null, staff.id]);
    const done = async (row: any, status: string, extra: Record<string, unknown>) => {
      await audit(db, actor, { action: 'SEEDFI_AFFORDABILITY_COMPLETED', entityType: 'seedfi_affordability_check', entityId: row.id,
        facilityId: f.id, customerId: f.customer_id, metadata: { provider: 'SeedFi', statementProvider: 'sterling', status, decisionEligible: false } });
      return ok(reply, { id: row.id, status, synthetic: false, decisionEligible: false, ...extra }, 201);
    };
    const fail = async (step: string) => {
      const row = await insert({ status: 'FAILED', errorCode: `SEEDFI_${step}_FAILED` });
      await audit(db, actor, { action: 'SEEDFI_AFFORDABILITY_FAILED', entityType: 'seedfi_affordability_check', entityId: row.id,
        facilityId: f.id, customerId: f.customer_id, outcome: 'FAILURE', metadata: { provider: 'SeedFi', step } });
      return unprocessable('SEEDFI_UNAVAILABLE', `The SeedFi ${step.toLowerCase()} step failed. No credit decision was made.`);
    };
    const where = { provider: 'sterling' as const, accountIdentifier: account, start: period.start, end: period.end, customerId: providerCustomerId };
    try { await client.fetchStatement({ ...where, loanAppId, organization: 'Credit360' }, permission); } catch { throw await fail('FETCH'); }
    let analysis;
    try { analysis = parseSeedFiStatementAnalysis(await client.analyzeStatement({ ...where, windowMonths: 6 }, permission)); }
    catch { throw await fail('ANALYSIS'); }
    const base = { analysisId: analysis.analysisId, avg: analysis.averageMonthlyIncome, months: analysis.monthsFound,
      gambling: analysis.hasGamblingActivity, message: analysis.message };
    if (analysis.insufficientHistory || analysis.averageMonthlyIncome <= 0)
      return done(await insert({ ...base, status: 'INSUFFICIENT_HISTORY' }), 'INSUFFICIENT_HISTORY', { analysis, affordability: null });
    let affordability;
    try {
      affordability = parseSeedFiAffordability(await client.checkAffordability({ loanAppId, customerId: providerCustomerId,
        analysisId: analysis.analysisId, loanAmount, loanTermMonths, interestRate: body.interestRate }, permission));
    } catch { throw await fail('AFFORDABILITY'); }
    const row = await insert({ ...base, status: 'COMPLETED', score: affordability.score, decision: affordability.decision,
      dti: affordability.dti, capacity: affordability.repaymentCapacity, suggested: affordability.suggestedLoanAmount });
    return done(row, 'COMPLETED', { analysis, affordability });
  });
}
