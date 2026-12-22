import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool, maybe } from '../../db/pool.js';
import { ok, parse, requireAnyPerm } from '../../http/context.js';
import { loadFacility } from '../facilities/access.js';
import { providerReadiness } from '../../integrations/provider-readiness.js';

/**
 * Staff-only, read-only integration preview. No third-party calls, no BVN/NIN sent,
 * and no writes to any lending decision, bureau result or financial assessment.
 */
export async function creditIntelligenceRoutes(app: FastifyInstance) {
  const db = getPool();

  app.get('/api/credit-intelligence/provider-status', async (req, reply) => {
    requireAnyPerm(req, ['bureau.request', 'financials.validate', 'risk.assess']);
    return ok(reply, providerReadiness().map((p) => ({
      provider: p.provider,
      configured: p.credentialPresent,
      endpointConfigured: p.endpointConfigured,
      connectionTested: false,
      status: 'NOT_CONNECTED' as const,
      syntheticStagingEnabled: p.provider === 'SeedFi' && process.env.APP_ENV === 'staging' && process.env.SEEDFI_STAGING_APPROVED === 'true' && Boolean(process.env.SEEDFI_API_KEY) && Boolean(process.env.SEEDFI_TEST_APPLICANT_JSON) && Boolean(process.env.SEEDFI_TEST_BVNS),
      syntheticAffordabilityEnabled: p.provider === 'SeedFi' && process.env.APP_ENV === 'staging' && process.env.SEEDFI_STAGING_APPROVED === 'true' && Boolean(process.env.SEEDFI_API_KEY),
      blocker: p.blockers,
    })));
  });

  app.get('/api/facilities/:id/credit-intelligence', async (req, reply) => {
    requireAnyPerm(req, ['bureau.request', 'financials.validate', 'risk.assess']);
    const { id } = parse(z.object({ id: z.uuid() }), req.params);
    const f = await loadFacility(db, req, id);

    // External results are read from dedicated advisory tables; synthetic checks stay explicitly labelled.
    const seedfiResult = await maybe<any>(db,
      `SELECT reviewed_score, synthetic, status, created_at FROM seedfi_score_check
       WHERE facility_id=$1 AND status='COMPLETED' ORDER BY synthetic ASC, created_at DESC LIMIT 1`, [f.id]);
    const periculumResult = await maybe<any>(db,
      `SELECT average_monthly_credits, average_monthly_debits, total_credit_turnover, total_debit_turnover,
              status, created_at, transaction_count, provider_reference
       FROM periculum_analytics_check WHERE facility_id=$1 AND status='COMPLETED'
       ORDER BY created_at DESC LIMIT 1`, [f.id]);
    const seedfi = {
      provider: 'SeedFi',
      mode: seedfiResult ? (seedfiResult.synthetic ? 'SYNTHETIC_TEST' : 'STAGING_RECORDED') : 'UNAVAILABLE',
      status: seedfiResult?.status ?? 'NO_SCORE_RECORDED',
      score: seedfiResult?.reviewed_score === undefined ? null : Number(seedfiResult.reviewed_score),
      riskBand: null,
      reportReference: null,
      decisionEligible: false,
      note: seedfiResult ? 'This is an advisory SeedFi Seed Score, not a bureau report.' : 'No SeedFi assessment has been recorded.',
    };

    // Internal analytics from the latest EXISTING Credit360 analysis.
    // This is NOT a Periculum API response and must never be represented as one.
    const analysis = await maybe<any>(db,
      'SELECT id, created_at, statement_ids, summary, monthly, issues FROM statement_analysis WHERE facility_id=$1 ORDER BY created_at DESC LIMIT 1', [f.id]);
    const statements = analysis
      ? await db.query('SELECT count(*)::int AS n FROM bank_statement WHERE id = ANY($1::uuid[]) AND status = \'VALIDATED\'', [analysis.statement_ids])
      : null;
    const validatedCount: number = statements?.rows[0]?.n ?? 0;
    const statementCount: number = analysis?.statement_ids?.length ?? 0;
    const allValidated = !!analysis && statementCount > 0 && validatedCount === statementCount;
    const periculum = {
      provider: 'Periculum',
      mode: 'INTERNAL_ANALYSIS' as const,
      providerConnected: false,
      status: analysis ? (allValidated ? 'INTERNAL_ANALYSIS_AVAILABLE' : 'PROVISIONAL_STATEMENTS') : 'NO_INTERNAL_ANALYSIS',
      source: 'Credit360 internal statement analysis (NOT Periculum)',
      analysedAt: analysis?.created_at ?? null,
      analysisId: analysis?.id ?? null,
      summary: analysis?.summary ?? null,
      monthly: analysis?.monthly?.totals ?? [],
      issues: analysis?.issues ?? [],
      validatedStatementCount: validatedCount,
      statementCount,
      decisionEligible: false,
      note: 'For review only. Run and validate bank statements in Credit360; this does not constitute a provider report or an automatic credit decision.',
    };
    return ok(reply, {
      facilityId: f.id,
      classification: 'DEVELOPMENT_PREVIEW',
      customerDataSentExternally: false,
      providerCallsMade: false,
      eligibleForAutomatedApproval: false,
      seedfi,
      periculum,
      periculumExternal: periculumResult ? {
        provider: 'Periculum', source: 'Periculum Insights', status: periculumResult.status,
        averageMonthlyCredits: Number(periculumResult.average_monthly_credits),
        averageMonthlyDebits: Number(periculumResult.average_monthly_debits),
        totalCreditTurnover: periculumResult.total_credit_turnover === null ? null : Number(periculumResult.total_credit_turnover),
        totalDebitTurnover: periculumResult.total_debit_turnover === null ? null : Number(periculumResult.total_debit_turnover),
        transactionCount: periculumResult.transaction_count, recordedAt: periculumResult.created_at,
        providerReference: periculumResult.provider_reference, decisionEligible: false,
      } : null,
    });
  });
}
