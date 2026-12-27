import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool, maybe, one, q } from '../../db/pool.js';
import { actorOf, ok, parse, requireAnyPerm, requireStaff } from '../../http/context.js';
import { forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { loadFacility } from '../facilities/access.js';
import { audit } from '../audit/audit.js';
import { IntegrationError } from '../../integrations/types.js';
import {
  parsePericulumCreditScore, periculumProcessing, periculumStatementKey, stagingPericulumClient, syntheticPericulumStatementPdf,
  type PericulumInsightsClient,
} from '../../integrations/credit-intelligence.js';
import { getObject } from '../documents/storage.js';

const params = z.object({ id: z.uuid() });
const limit = { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } };
const realApproved = () => process.env.APP_ENV === 'staging' && process.env.PERICULUM_REAL_STAGING_APPROVED === 'true';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Safe, short error code for the record (provider messages already have digits masked). */
const errorCode = (step: string, e: unknown) => `${step}:${(e instanceof IntegrationError ? e.message : 'unexpected error')
  .replace(/^Periculum:\s*/, '').replace('Provider request failed ', '').replace(/^\(HTTP (\d{3})\)/, 'HTTP $1').slice(0, 150)}`;
/** Delay between credit-score attempts while Periculum finishes processing the statement (test hook). */
export const scoreRetry = { attempts: 3, delayMs: 5000, pollAttempts: 8, pollDelayMs: 5000 };

const publicRow = (r: any) => ({
  id: r.id, synthetic: r.synthetic, status: r.status, failedStep: r.failed_step,
  statementKey: r.statement_key === null ? null : Number(r.statement_key), transactionCount: r.transaction_count,
  baseScore: r.base_score === null ? null : Number(r.base_score), rulesScore: r.rules_score === null ? null : Number(r.rules_score),
  calculatedScore: r.calculated_score === null ? null : Number(r.calculated_score), didPass: r.did_pass,
  passCount: r.pass_count, failCount: r.fail_count, scorecardType: r.scorecard_type, errorCode: r.error_code,
  createdAt: r.created_at, provider: 'Periculum', decisionEligible: false,
});

/**
 * Periculum credit score: JSON statement analytics gives a statement key, then /creditscore/{key}.
 * Synthetic test: made-up transactions only. Real: the facility's validated NGN statements, with the business's
 * Periculum consent and real-data approval. Advisory only; never a decision.
 */
export async function periculumScoreRoutes(app: FastifyInstance) {
  const db = getPool();

  async function run(client: PericulumInsightsClient, ctx: { facility: any; staffId: string; synthetic: boolean; consentId: string | null;
    pdf: Buffer; fileName: string; transactionCount: number; statementType: 'BUSINESS' | 'CONSUMER'; actor: any }) {
    const permission = { consentRecorded: !ctx.synthetic, stagingApproved: true, syntheticApproved: ctx.synthetic };
    const insert = (v: Record<string, unknown>) => one<any>(db,
      `INSERT INTO periculum_credit_score_check(facility_id,customer_id,synthetic,consent_id,status,failed_step,statement_key,transaction_count,
        base_score,rules_score,calculated_score,did_pass,pass_count,fail_count,scorecard_type,error_code,requested_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [ctx.facility.id, ctx.facility.customer_id, ctx.synthetic, ctx.consentId, v.status, v.failedStep ?? null, v.statementKey ?? null,
        ctx.transactionCount, v.baseScore ?? null, v.rulesScore ?? null, v.calculatedScore ?? null, v.didPass ?? null,
        v.passCount ?? null, v.failCount ?? null, v.scorecardType ?? null, v.errorCode ?? null, ctx.staffId]);
    const finish = async (row: any, outcome: 'SUCCESS' | 'FAILURE') => {
      await audit(db, ctx.actor, { action: outcome === 'SUCCESS' ? 'PERICULUM_CREDIT_SCORE_COMPLETED' : 'PERICULUM_CREDIT_SCORE_FAILED',
        entityType: 'periculum_credit_score_check', entityId: row.id, facilityId: ctx.facility.id, customerId: ctx.facility.customer_id, outcome,
        metadata: { provider: 'Periculum', synthetic: ctx.synthetic, status: row.status, decisionEligible: false } });
      return publicRow(row);
    };
    // 1. Upload the PDF statement (PUT /statements), as the Bank's ARAF integration does.
    let statementKey: number | null;
    try {
      statementKey = periculumStatementKey(await client.uploadStatementPdf(ctx.pdf, ctx.fileName, ctx.statementType, permission));
    } catch (e) {
      return finish(await insert({ status: 'FAILED', failedStep: 'ANALYTICS', errorCode: errorCode('UPLOAD', e) }), 'FAILURE');
    }
    if (!statementKey) return finish(await insert({ status: 'FAILED', failedStep: 'ANALYTICS', errorCode: 'UPLOAD:no statement key in reply' }), 'FAILURE');
    // 2. Wait for Periculum to process it (GET /statements/{key}).
    let processing = { state: 'PROCESSING', status: 'UPLOADED' } as ReturnType<typeof periculumProcessing>;
    for (let i = 0; i < scoreRetry.pollAttempts; i++) {
      try { processing = periculumProcessing(await client.getStatement(statementKey, permission)); }
      catch (e) { processing = { state: 'PROCESSING', status: errorCode('STATUS', e) }; }
      if (processing.state !== 'PROCESSING') break;
      if (i < scoreRetry.pollAttempts - 1) await sleep(scoreRetry.pollDelayMs);
    }
    if (processing.state === 'FAILED')
      return finish(await insert({ status: 'FAILED', failedStep: 'ANALYTICS', statementKey, errorCode: `ANALYSIS:${processing.status}` }), 'FAILURE');
    if (processing.state === 'PROCESSING')
      return finish(await insert({ status: 'STATEMENT_ONLY', failedStep: 'CREDIT_SCORE', statementKey, errorCode: `STILL PROCESSING:${processing.status}` }), 'FAILURE');
    // 3. Score it (POST /creditscore/{key}).
    let lastError: unknown;
    for (let attempt = 1; attempt <= scoreRetry.attempts; attempt++) {
      try {
        const score = parsePericulumCreditScore(await client.creditScore(statementKey, permission));
        return finish(await insert({ status: 'COMPLETED', statementKey, ...score }), 'SUCCESS');
      } catch (e) {
        lastError = e;
        if (attempt < scoreRetry.attempts) await sleep(scoreRetry.delayMs);
      }
    }
    // The statement was analysed; the score can be retried later from the stored key.
    return finish(await insert({ status: 'STATEMENT_ONLY', failedStep: 'CREDIT_SCORE', statementKey, errorCode: errorCode('CREDIT_SCORE', lastError) }), 'FAILURE');
  }

  app.get('/api/facilities/:id/periculum-credit-scores', async (req, reply) => {
    requireAnyPerm(req, ['bureau.request', 'financials.validate', 'risk.assess']);
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const rows = await q<any>(db, `SELECT * FROM periculum_credit_score_check WHERE facility_id=$1 ORDER BY created_at DESC LIMIT 20`, [f.id]);
    return ok(reply, {
      syntheticEnabled: !!stagingPericulumClient(), realEnabled: realApproved() && !!stagingPericulumClient(),
      checks: rows.map(publicRow),
    });
  });

  // Connection test with made-up transactions: no customer data, no consent required.
  app.post('/api/facilities/:id/periculum-credit-score/synthetic', limit, async (req, reply) => {
    const staff = requireStaff(req, 'financials.validate');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const client = stagingPericulumClient();
    if (!client) throw unprocessable('PERICULUM_DISABLED', 'Periculum staging access is not configured.');
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString();
    const syn = syntheticPericulumStatementPdf(lastMonth);
    const result = await run(client, { facility: f, staffId: staff.id, synthetic: true, consentId: null, pdf: syn.pdf, fileName: syn.fileName,
      transactionCount: syn.transactionCount, statementType: 'BUSINESS', actor: actorOf(req) });
    return ok(reply, result, 201);
  });

  // Real application: the facility's validated NGN statements, with the business's Periculum consent.
  app.post('/api/facilities/:id/periculum-credit-score', limit, async (req, reply) => {
    const staff = requireStaff(req, 'financials.validate');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    if (!realApproved()) throw forbidden('Periculum checks on real customers are not approved in this environment.');
    const client = stagingPericulumClient();
    if (!client) throw unprocessable('PERICULUM_DISABLED', 'Periculum staging access is not configured.');
    const consent = await maybe<any>(db, `SELECT id FROM periculum_statement_consent WHERE facility_id=$1 AND customer_id=$2 AND revoked_at IS NULL
      ORDER BY created_at DESC LIMIT 1`, [f.id, f.customer_id]);
    if (!consent) throw unprocessable('PERICULUM_CONSENT', 'The customer must first give permission for Periculum statement analysis.');
    const recent = await maybe(db, `SELECT 1 FROM periculum_credit_score_check WHERE facility_id=$1 AND synthetic=false AND status='COMPLETED'
      AND created_at > now() - interval '24 hours'`, [f.id]);
    if (recent) throw unprocessable('PERICULUM_REPEAT', 'A Periculum credit score already exists for this application in the past 24 hours.');
    // The most recent validated NGN statement, sent as its original PDF (as the Bank's ARAF integration does).
    const st = await maybe<any>(db, `SELECT s.id, s.period_end, v.storage_key, v.enc_wrapped_key, v.enc_iv, v.enc_tag, v.detected_mime,
        (SELECT count(*)::int FROM bank_transaction t WHERE t.statement_id=s.id) AS txn_count
      FROM bank_statement s JOIN document_version v ON v.id=s.document_version_id
      WHERE s.facility_id=$1 AND s.status='VALIDATED' AND s.currency='NGN' ORDER BY s.period_end DESC LIMIT 1`, [f.id]);
    if (!st) throw unprocessable('PERICULUM_STATEMENTS', 'A validated NGN bank statement is required first.');
    if (st.detected_mime !== 'application/pdf') throw unprocessable('PERICULUM_STATEMENTS', 'The validated statement must be a PDF to send to Periculum.');
    const pdf = await getObject(st);
    const result = await run(client, { facility: f, staffId: staff.id, synthetic: false, consentId: consent.id, pdf,
      fileName: `${f.facility_ref ?? f.id}-statement-${st.id.slice(0, 8)}.pdf`, transactionCount: st.txn_count ?? 0,
      statementType: 'BUSINESS', actor: actorOf(req) });
    return ok(reply, result, 201);
  });

  // Retry only the credit-score step for a statement Periculum already analysed.
  app.post('/api/facilities/:id/periculum-credit-score/:checkId/retry', limit, async (req, reply) => {
    const staff = requireStaff(req, 'financials.validate');
    const { id, checkId } = parse(z.object({ id: z.uuid(), checkId: z.uuid() }), req.params);
    const f = await loadFacility(db, req, id);
    const prior = await maybe<any>(db, `SELECT * FROM periculum_credit_score_check WHERE id=$1 AND facility_id=$2`, [checkId, f.id]);
    if (!prior) throw notFound('Periculum check');
    if (prior.status !== 'STATEMENT_ONLY' || !prior.statement_key) throw unprocessable('PERICULUM_NOT_RETRYABLE', 'Only an analysed statement without a score can be retried.');
    if (!prior.synthetic && !realApproved()) throw forbidden('Periculum checks on real customers are not approved in this environment.');
    const client = stagingPericulumClient();
    if (!client) throw unprocessable('PERICULUM_DISABLED', 'Periculum staging access is not configured.');
    const permission = { consentRecorded: !prior.synthetic, stagingApproved: true, syntheticApproved: prior.synthetic };
    let row;
    try {
      const processing = periculumProcessing(await client.getStatement(Number(prior.statement_key), permission));
      if (processing.state !== 'PROCESSED') throw new IntegrationError('Periculum', `Statement not ready (${processing.status})`, false);
      const score = parsePericulumCreditScore(await client.creditScore(Number(prior.statement_key), permission));
      row = await one<any>(db, `INSERT INTO periculum_credit_score_check(facility_id,customer_id,synthetic,consent_id,status,statement_key,transaction_count,
        base_score,rules_score,calculated_score,did_pass,pass_count,fail_count,scorecard_type,requested_by)
        VALUES($1,$2,$3,$4,'COMPLETED',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [f.id, f.customer_id, prior.synthetic, prior.consent_id, prior.statement_key, prior.transaction_count, score.baseScore, score.rulesScore,
          score.calculatedScore, score.didPass, score.passCount, score.failCount, score.scorecardType, staff.id]);
    } catch (e) {
      row = await one<any>(db, `INSERT INTO periculum_credit_score_check(facility_id,customer_id,synthetic,consent_id,status,failed_step,statement_key,transaction_count,error_code,requested_by)
        VALUES($1,$2,$3,$4,'STATEMENT_ONLY','CREDIT_SCORE',$5,$6,$7,$8) RETURNING *`,
        [f.id, f.customer_id, prior.synthetic, prior.consent_id, prior.statement_key, prior.transaction_count, errorCode('CREDIT_SCORE', e), staff.id]);
    }
    await audit(db, actorOf(req), { action: row.status === 'COMPLETED' ? 'PERICULUM_CREDIT_SCORE_COMPLETED' : 'PERICULUM_CREDIT_SCORE_FAILED',
      entityType: 'periculum_credit_score_check', entityId: row.id, facilityId: f.id, customerId: f.customer_id,
      outcome: row.status === 'COMPLETED' ? 'SUCCESS' : 'FAILURE', metadata: { provider: 'Periculum', retry: true, decisionEligible: false } });
    return ok(reply, publicRow(row), 201);
  });
}
