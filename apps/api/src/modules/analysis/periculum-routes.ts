import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool, maybe, one, q } from '../../db/pool.js';
import { actorOf, ok, parse, requireCustomerRight, requireStaff } from '../../http/context.js';
import { forbidden, unprocessable } from '../../lib/errors.js';
import { loadFacility } from '../facilities/access.js';
import { audit } from '../audit/audit.js';
import { periculumBusinessPayload, parsePericulumBusinessAnalytics, stagingPericulumClient } from '../../integrations/credit-intelligence.js';

const params = z.object({ id: z.uuid() });
const consent = z.object({
  consent: z.literal(true), authorityConfirmed: z.literal(true),
  wordingVersion: z.literal('PERICULUM_STATEMENT_V1'),
});
const publicCheck = (r: any) => ({
  id: r.id, status: r.status, synthetic: r.synthetic,
  transactionCount: r.transaction_count, statementCount: r.statement_count,
  averageMonthlyCredits: r.average_monthly_credits === null ? null : Number(r.average_monthly_credits),
  averageMonthlyDebits: r.average_monthly_debits === null ? null : Number(r.average_monthly_debits),
  totalCreditTurnover: r.total_credit_turnover === null ? null : Number(r.total_credit_turnover),
  totalDebitTurnover: r.total_debit_turnover === null ? null : Number(r.total_debit_turnover),
  monthsAnalysed: r.months_analysed, providerReference: r.provider_reference,
  createdAt: r.created_at, provider: 'Periculum', source: 'Periculum Insights (advisory only)',
  decisionEligible: false,
});

export async function periculumRoutes(app: FastifyInstance) {
  const db = getPool();

  // The business authorises disclosure of its validated bank transactions to Periculum.
  app.post('/api/facilities/:id/periculum-consent', async (req, reply) => {
    const customer = requireCustomerRight(req, 'SUBMIT_REQUESTS');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    parse(consent, req.body);
    const row = await one<any>(db,
      `INSERT INTO periculum_statement_consent(facility_id,customer_id,wording_version,given_by,authority_confirmed)
       VALUES($1,$2,'PERICULUM_STATEMENT_V1',$3,true) RETURNING id,created_at`,
      [f.id, f.customer_id, customer.userId]);
    await audit(db, actorOf(req), { action: 'PERICULUM_CONSENT_RECORDED', entityType: 'periculum_statement_consent',
      entityId: row.id, facilityId: f.id, customerId: f.customer_id,
      metadata: { wordingVersion: 'PERICULUM_STATEMENT_V1' } });
    return ok(reply, { consentId: row.id, recordedAt: row.created_at }, 201);
  });

  app.post('/api/facilities/:id/periculum-consent/revoke', async (req, reply) => {
    requireCustomerRight(req, 'SUBMIT_REQUESTS');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const revoked = await q(db,
      `UPDATE periculum_statement_consent SET revoked_at=now()
       WHERE facility_id=$1 AND customer_id=$2 AND revoked_at IS NULL RETURNING id`, [f.id, f.customer_id]);
    await audit(db, actorOf(req), { action: 'PERICULUM_CONSENT_REVOKED', entityType: 'periculum_statement_consent',
      facilityId: f.id, customerId: f.customer_id, metadata: { count: revoked.length } });
    return ok(reply, { revoked: revoked.length });
  });

  app.get('/api/facilities/:id/periculum-status', async (req, reply) => {
    requireStaff(req, 'financials.validate');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const active = await maybe(db,
      `SELECT 1 FROM periculum_statement_consent
       WHERE facility_id=$1 AND customer_id=$2 AND revoked_at IS NULL LIMIT 1`, [f.id, f.customer_id]);
    const rows = await q<{ total: number; validated: number; transactions: number }>(db,
      `SELECT count(DISTINCT s.id)::int AS total,
       count(DISTINCT s.id) FILTER (WHERE s.status='VALIDATED')::int AS validated,
       count(t.id) FILTER (WHERE s.status='VALIDATED' AND t.uncertain=false AND (t.credit_minor>0 OR t.debit_minor>0))::int AS transactions
       FROM bank_statement s LEFT JOIN bank_transaction t ON t.statement_id=s.id
       WHERE s.facility_id=$1`, [f.id]);
    return ok(reply, { consentRecorded: !!active, statementCount: rows[0]?.total ?? 0,
      validatedStatementCount: rows[0]?.validated ?? 0, eligibleTransactionCount: rows[0]?.transactions ?? 0,
      stagingConfigured: !!stagingPericulumClient(),
      note: 'Only validated, certain NGN transactions from this facility may be disclosed after explicit permission.' });
  });

  app.get('/api/facilities/:id/periculum-checks', async (req, reply) => {
    requireStaff(req);
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const rows = await q(db,
      `SELECT * FROM periculum_analytics_check WHERE facility_id=$1 ORDER BY created_at DESC LIMIT 50`, [f.id]);
    return ok(reply, rows.map(publicCheck));
  });

  app.post('/api/facilities/:id/periculum-checks', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (req, reply) => {
    const staff = requireStaff(req, 'financials.validate');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    if (process.env.APP_ENV !== 'staging' || process.env.PERICULUM_REAL_STAGING_APPROVED !== 'true')
      throw forbidden('Periculum data-sharing is not approved in this environment.');
    const client = stagingPericulumClient();
    if (!client) throw unprocessable('PERICULUM_DISABLED', 'Confirmed OAuth credentials and approved Periculum staging URLs are required.');
    const active = await maybe<any>(db,
      `SELECT id FROM periculum_statement_consent
       WHERE facility_id=$1 AND customer_id=$2 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [f.id, f.customer_id]);
    if (!active) throw unprocessable('PERICULUM_CONSENT', 'Specific customer-authorised bank transaction disclosure consent is required.');
    const previous = await maybe(db,
      `SELECT 1 FROM periculum_analytics_check WHERE facility_id=$1 AND status='COMPLETED'
       AND created_at > now() - interval '24 hours'`, [f.id]);
    if (previous) throw unprocessable('PERICULUM_REPEAT', 'A Periculum result already exists for this facility in the past 24 hours.');
    const statementRows = await q<any>(db,
      `SELECT id,status,currency FROM bank_statement WHERE facility_id=$1 ORDER BY created_at`, [f.id]);
    if (!statementRows.length || statementRows.some(s => s.status !== 'VALIDATED' || s.currency !== 'NGN'))
      throw unprocessable('PERICULUM_STATEMENTS', 'All selected statements must be validated NGN statements before external analysis.');
    const txns = await q<any>(db,
      `SELECT t.txn_date,t.description_norm,t.description_raw,t.credit_minor,t.debit_minor,t.uncertain
       FROM bank_transaction t JOIN bank_statement s ON s.id=t.statement_id
       WHERE s.facility_id=$1 AND s.status='VALIDATED' ORDER BY t.txn_date,t.line_no LIMIT 10001`, [f.id]);
    if (txns.length > 10000 || !txns.length || txns.some(t => t.uncertain || (Number(t.credit_minor)>0 && Number(t.debit_minor)>0)))
      throw unprocessable('PERICULUM_TRANSACTIONS', 'Validated, unambiguous transactions (up to 10,000) are required.');
    const transactions = txns.filter(t => Number(t.credit_minor)>0 || Number(t.debit_minor)>0).map(t => ({
      transactionDate: String(t.txn_date).slice(0,10) + 'T00:00:00',
      details: String(t.description_norm || t.description_raw || 'Bank transaction').slice(0,500),
      amount: (Number(t.credit_minor)>0 ? Number(t.credit_minor) : Number(t.debit_minor)) / 100,
      type: Number(t.credit_minor)>0 ? 'credit' as const : 'debit' as const,
    }));
    if (transactions.length < 1) throw unprocessable('PERICULUM_EMPTY', 'No eligible transactions to analyse.');
    const actor = actorOf(req);
    let result;
    try {
      const payload = periculumBusinessPayload(f.customer_id, transactions);
      result = parsePericulumBusinessAnalytics(await client.businessTransactionAnalytics(payload,
        { consentRecorded: true, stagingApproved: true }));
    } catch {
      const failed = await one<any>(db,
        `INSERT INTO periculum_analytics_check(facility_id,customer_id,consent_id,status,transaction_count,statement_count,requested_by,error_code)
         VALUES($1,$2,$3,'PROVIDER_UNAVAILABLE',$4,$5,$6,'PERICULUM_UNAVAILABLE') RETURNING id`,
        [f.id,f.customer_id,active.id,transactions.length,statementRows.length,staff.id]);
      await audit(db, actor, { action: 'PERICULUM_ANALYTICS_FAILED', entityType: 'periculum_analytics_check',
        entityId: failed.id, facilityId: f.id, customerId: f.customer_id, outcome: 'FAILURE',
        metadata: { provider: 'Periculum', staging: true } });
      throw unprocessable('PERICULUM_UNAVAILABLE', 'Periculum analytics could not be validated. No credit decision was made.');
    }
    const row = await one<any>(db,
      `INSERT INTO periculum_analytics_check(facility_id,customer_id,consent_id,status,transaction_count,statement_count,
        average_monthly_credits,average_monthly_debits,total_credit_turnover,total_debit_turnover,months_analysed,
        provider_reference,requested_by)
       VALUES($1,$2,$3,'COMPLETED',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [f.id,f.customer_id,active.id,transactions.length,statementRows.length,result.averageMonthlyCredits,
        result.averageMonthlyDebits,result.totalCreditTurnover,result.totalDebitTurnover,result.monthsAnalysed,
        result.reference,staff.id]);
    await audit(db, actor, { action: 'PERICULUM_ANALYTICS_COMPLETED', entityType: 'periculum_analytics_check',
      entityId: row.id, facilityId: f.id, customerId: f.customer_id,
      metadata: { provider: 'Periculum', staging: true, advisoryOnly: true, transactionCount: transactions.length } });
    return ok(reply, publicCheck(row), 201);
  });
}
