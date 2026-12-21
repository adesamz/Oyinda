import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool, maybe, one, q } from '../../db/pool.js';
import { actorOf, ok, parse, requireCustomerRight, requireStaff } from '../../http/context.js';
import { decryptField, encryptField } from '../../lib/crypto.js';
import { forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { loadFacility } from '../facilities/access.js';
import { audit } from '../audit/audit.js';
import { requestSeedFiScore, stagingSeedFiClient } from '../../integrations/credit-intelligence.js';

const params = z.object({ id: z.uuid() });
const consentBody = z.object({
  partyId: z.uuid(),
  phoneNumber: z.string().regex(/^(?:0[789][01]\d{8}|\+234[789][01]\d{8})$/),
  gender: z.enum(['male','female']),
  consent: z.literal(true),
  authorityConfirmed: z.literal(true),
  wordingVersion: z.literal('SEEDFI_SCORE_V1'),
});
const publicScore = (r: any) => ({
  id: r.id, partyId: r.party_id, synthetic: r.synthetic, status: r.status,
  reviewedScore: r.reviewed_score === null ? null : Number(r.reviewed_score),
  overallScore: r.overall_score === null ? null : Number(r.overall_score),
  hasCreditHistory: r.has_credit_history, validUntil: r.valid_until,
  dummyData: r.dummy_data, requestedAt: r.created_at,
  decisionEligible: false, source: 'SeedFi Seed Score (advisory, not a bureau report)',
});
export async function seedFiScoreRoutes(app: FastifyInstance) {
  const db = getPool();
  const limit = { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } };

  // The customer's authorised portal representative records purpose-specific permission.
  app.post('/api/facilities/:id/seedfi-consent', limit, async (req, reply) => {
    const customer = requireCustomerRight(req, 'SUBMIT_REQUESTS');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const body = parse(consentBody, req.body);
    const party = await maybe<any>(db,
      'SELECT id FROM business_party WHERE customer_id=$1 AND id=$2 AND deleted_at IS NULL',
      [f.customer_id, body.partyId]);
    if (!party) throw notFound('Party');
    const record = await one<any>(db,
      `INSERT INTO seedfi_score_consent(facility_id,customer_id,party_id,wording_version,phone_enc,gender,given_by,authority_confirmed)
       VALUES($1,$2,$3,'SEEDFI_SCORE_V1',$4,$5,$6,true) RETURNING id,created_at`,
      [f.id, f.customer_id, party.id, encryptField(body.phoneNumber), body.gender, customer.userId]);
    await audit(db, actorOf(req), { action: 'SEEDFI_CONSENT_RECORDED', entityType: 'seedfi_score_consent',
      entityId: record.id, facilityId: f.id, customerId: f.customer_id, metadata: { partyId: party.id, wordingVersion: 'SEEDFI_SCORE_V1' } });
    return ok(reply, { consentId: record.id, recordedAt: record.created_at }, 201);
  });

  app.post('/api/facilities/:id/seedfi-consent/revoke', async (req, reply) => {
    requireCustomerRight(req, 'SUBMIT_REQUESTS');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const { partyId } = parse(z.object({ partyId: z.uuid() }), req.body);
    const rows = await q(db,
      `UPDATE seedfi_score_consent SET revoked_at=now()
       WHERE facility_id=$1 AND customer_id=$2 AND party_id=$3 AND revoked_at IS NULL RETURNING id`,
      [f.id, f.customer_id, partyId]);
    await audit(db, actorOf(req), { action: 'SEEDFI_CONSENT_REVOKED', entityType: 'seedfi_score_consent',
      facilityId: f.id, customerId: f.customer_id, metadata: { partyId, count: rows.length } });
    return ok(reply, { revoked: rows.length });
  });

  app.get('/api/facilities/:id/seedfi-scores', async (req, reply) => {
    requireStaff(req);
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const rows = await q(db,
      `SELECT id,party_id,synthetic,status,reviewed_score,overall_score,has_credit_history,valid_until,dummy_data,created_at
       FROM seedfi_score_check WHERE facility_id=$1 ORDER BY created_at DESC LIMIT 50`, [f.id]);
    return ok(reply, rows.map(publicScore));
  });

  app.get('/api/facilities/:id/seedfi-consent-status', async (req, reply) => {
    requireStaff(req, 'bureau.request');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const rows = await q<any>(db,
      `SELECT p.id AS party_id,p.full_name,
       EXISTS (SELECT 1 FROM seedfi_score_consent c WHERE c.facility_id=$1 AND c.party_id=p.id
           AND c.revoked_at IS NULL) AS consent_recorded,
       (p.bvn_enc IS NOT NULL AND p.date_of_birth IS NOT NULL AND EXISTS (SELECT 1 FROM identity_verification v WHERE v.party_id=p.id AND v.customer_id=p.customer_id AND v.kind='BVN' AND v.status='VERIFIED')) AS identity_ready
       FROM business_party p WHERE p.customer_id=$2 AND p.deleted_at IS NULL ORDER BY p.created_at`,
      [f.id, f.customer_id]);
    return ok(reply, rows.map(r => ({ partyId: r.party_id, name: r.full_name,
      consentRecorded: r.consent_recorded, identityReady: r.identity_ready })));
  });

  // Intentionally gated OFF until explicitly approved in staging and a customer consent exists.
  app.post('/api/facilities/:id/seedfi-scores', limit, async (req, reply) => {
    const staff = requireStaff(req, 'bureau.request');
    const f = await loadFacility(db, req, parse(params, req.params).id);
    const { partyId } = parse(z.object({ partyId: z.uuid() }), req.body);
    if (process.env.APP_ENV !== 'staging' || process.env.SEEDFI_REAL_STAGING_APPROVED !== 'true')
      throw forbidden('Real applicant SeedFi checks have not been approved for staging.');
    const client = stagingSeedFiClient();
    if (!client) throw unprocessable('SEEDFI_DISABLED', 'SeedFi staging is not configured.');
    const p = await maybe<any>(db,
      `SELECT p.id,p.full_name,p.bvn_enc,p.date_of_birth FROM business_party p WHERE p.customer_id=$1 AND p.id=$2 AND p.deleted_at IS NULL AND EXISTS (SELECT 1 FROM identity_verification v WHERE v.party_id=p.id AND v.customer_id=p.customer_id AND v.kind='BVN' AND v.status='VERIFIED')`,
      [f.customer_id, partyId]);
    if (!p) throw notFound('Party');
    if (!p.bvn_enc || !p.date_of_birth) throw unprocessable('SEEDFI_IDENTITY', 'Verified BVN identity and date of birth are required.');
    const consent = await maybe<any>(db,
      `SELECT * FROM seedfi_score_consent WHERE facility_id=$1 AND party_id=$2 AND customer_id=$3
       AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [f.id, partyId, f.customer_id]);
    if (!consent) throw unprocessable('SEEDFI_CONSENT', 'Customer-authorised SeedFi credit-scoring consent is required.');
    const prior = await maybe(db,
      `SELECT 1 FROM seedfi_score_check WHERE facility_id=$1 AND party_id=$2
       AND created_at > now() - interval '24 hours' AND status='COMPLETED'`,
      [f.id, partyId]);
    if (prior) throw unprocessable('SEEDFI_REPEAT', 'A completed SeedFi check exists within the last 24 hours.');
    const names = String(p.full_name).trim().split(/\s+/);
    if (names.length < 2) throw unprocessable('SEEDFI_NAME', 'A verified first and last name are required.');
    const actor = actorOf(req);
    let score;
    try {
      score = await requestSeedFiScore(client, {
        customerId: f.customer_id, firstName: names[0]!, lastName: names.slice(1).join(' '),
        bvn: decryptField(p.bvn_enc), dateOfBirth: p.date_of_birth instanceof Date ? p.date_of_birth.toISOString().slice(0,10) : String(p.date_of_birth).slice(0,10),
        phoneNumber: decryptField(consent.phone_enc), gender: consent.gender,
        loanDurationMonths: f.tenor_months ?? undefined,
      }, { consentRecorded: true, stagingApproved: true });
    } catch {
      const failed = await one<any>(db,
        `INSERT INTO seedfi_score_check(facility_id,customer_id,party_id,consent_id,synthetic,status,dummy_data,requested_by,error_code)
        VALUES ($1,$2,$3,$4,false,'PROVIDER_UNAVAILABLE',false,$5,'SEEDFI_UNAVAILABLE') RETURNING id`,
        [f.id,f.customer_id,partyId,consent.id,staff.id]);
      await audit(db, actor, { action: 'SEEDFI_SCORE_FAILED', entityType: 'seedfi_score_check',
        entityId: failed.id, facilityId: f.id, customerId: f.customer_id, outcome: 'FAILURE',
        metadata: { provider: 'SeedFi', staging: true, partyId } });
      throw unprocessable('SEEDFI_UNAVAILABLE', 'SeedFi could not return a verified score; no decision was made.');
    }
    if (score.isDummyData) throw unprocessable('SEEDFI_DUMMY', 'A synthetic response cannot be saved as a real applicant assessment.');
    const row = await one<any>(db,
      `INSERT INTO seedfi_score_check(facility_id,customer_id,party_id,consent_id,synthetic,status,
         reviewed_score,overall_score,has_credit_history,valid_until,dummy_data,requested_by)
       VALUES($1,$2,$3,$4,false,'COMPLETED',$5,$6,$7,$8,false,$9) RETURNING *`,
      [f.id, f.customer_id, partyId, consent.id, score.reviewedScore,
       score.overallScore, score.hasCreditHistory, score.validUntil, staff.id]);
    await audit(db, actor, { action: 'SEEDFI_SCORE_COMPLETED', entityType: 'seedfi_score_check',
      entityId: row.id, facilityId: f.id, customerId: f.customer_id,
      metadata: { provider: 'SeedFi', staging: true, partyId, advisoryOnly: true } });
    return ok(reply, publicScore(row), 201);
  });
}
