import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool, one } from '../../db/pool.js';
import { actorOf, ok, parse, requireAnyPerm, requireStaff } from '../../http/context.js';
import { loadFacility } from '../facilities/access.js';
import { audit } from '../audit/audit.js';
import { unprocessable } from '../../lib/errors.js';
import {
  SEEDFI_STATEMENT_PERSONAS, parseSeedFiAffordability, parseSeedFiStatementAnalysis, stagingSeedFiAnalysisClient,
} from '../../integrations/credit-intelligence.js';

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
      `SELECT id, persona, status, average_monthly_income, months_found, has_gambling_activity, loan_amount, loan_term_months,
              interest_rate, affordability_score, affordability_decision, dti, repayment_capacity, suggested_loan_amount,
              provider_message, error_code, created_at
       FROM seedfi_affordability_check WHERE facility_id=$1 ORDER BY created_at DESC LIMIT 20`, [facility.id]);
    const n = (v: unknown) => v === null || v === undefined ? null : Number(v);
    return ok(reply, r.rows.map((x: any) => ({
      id: x.id, synthetic: true, persona: x.persona, status: x.status,
      averageMonthlyIncome: n(x.average_monthly_income), monthsFound: x.months_found, hasGamblingActivity: x.has_gambling_activity,
      loanAmount: n(x.loan_amount), loanTermMonths: x.loan_term_months, interestRate: n(x.interest_rate),
      affordabilityScore: n(x.affordability_score), affordabilityDecision: x.affordability_decision, dti: n(x.dti),
      repaymentCapacity: n(x.repayment_capacity), suggestedLoanAmount: n(x.suggested_loan_amount),
      providerMessage: x.provider_message, errorCode: x.error_code, createdAt: x.created_at, decisionEligible: false,
    })));
  });
}
