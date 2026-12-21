import { describe, expect, it, vi } from 'vitest';
import { parseSeedFiScore, requestSeedFiScore, seedFiRequestBody, stagingSeedFiClient } from '../src/integrations/credit-intelligence.js';

const applicant = {
  customerId: 'synthetic-test-customer',
  firstName: 'Test',
  lastName: 'Applicant',
  bvn: '12345678901',
  dateOfBirth: '1990-01-01',
  phoneNumber: '+2348031234567',
  gender: 'female' as const,
  loanDurationMonths: 6,
};
const seedScore = {
  data: { credit_score: {
    overall_seedfi_score: 700, reviewed_seedfi_score: 550,
    user_has_credit_history: true, is_dummy_data: true,
    payment_history: { signal: 'synthetic' },
  } },
};
describe('SeedFi staging integration adapted from ARAF', () => {
  it('maps required payload to SeedFi API v2 fields', () => {
    expect(seedFiRequestBody(applicant)).toEqual({
      customer_id: 'synthetic-test-customer', first_name: 'Test', last_name: 'Applicant',
      bvn: '12345678901', date_of_birth: '1990-01-01', phone_number: '08031234567',
      gender: 'female', loan_duration_in_month: 6,
    });
  });
  it('uses reviewed score, never overall score, with synthetic provenance', () => {
    expect(parseSeedFiScore(seedScore)).toMatchObject({
      reviewedScore: 550, overallScore: 700, isDummyData: true, decisionEligible: false,
    });
  });
  it('rejects out-of-range, malformed and missing reviewed scores', () => {
    expect(() => parseSeedFiScore({ credit_score: { overall_seedfi_score: 900 } })).toThrow(/valid scores/);
    expect(() => parseSeedFiScore({ credit_score: { overall_seedfi_score: 600, reviewed_seedfi_score: 'oops' } })).toThrow(/valid scores/);
    expect(() => parseSeedFiScore({ credit_score: {} })).toThrow(/valid scores/);
  });
  it('does not activate outside explicit staging approval', () => {
    const cfg = { APP_ENV: 'production', SEEDFI_STAGING_APPROVED: 'true', SEEDFI_API_KEY: 'not-a-real-key' } as NodeJS.ProcessEnv;
    expect(stagingSeedFiClient(cfg)).toBeNull();
    expect(stagingSeedFiClient({ ...cfg, APP_ENV: 'staging', SEEDFI_STAGING_APPROVED: 'false' })).toBeNull();
    expect(() => stagingSeedFiClient({ ...cfg, APP_ENV: 'staging', SEEDFI_BASE_URL: 'https://malicious.invalid' })).toThrow(/approved/);
  });
  it('does not transmit data unless consent and staging approval are both present', async () => {
    const transport = vi.fn<typeof fetch>();
    const client = stagingSeedFiClient({ APP_ENV: 'staging', SEEDFI_STAGING_APPROVED: 'true', SEEDFI_API_KEY: 'synthetic' }, transport)!;
    await expect(requestSeedFiScore(client, applicant, { consentRecorded: false, stagingApproved: true })).rejects.toThrow(/consent/);
    expect(transport).not.toHaveBeenCalled();
  });
  it('calls the documented staging endpoint with X-API-Key and parses result', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(seedScore), { status: 200 }));
    const client = stagingSeedFiClient({ APP_ENV: 'staging', SEEDFI_STAGING_APPROVED: 'true', SEEDFI_API_KEY: 'synthetic' }, transport)!;
    const score = await requestSeedFiScore(client, applicant, { consentRecorded: true, stagingApproved: true });
    expect(score.reviewedScore).toBe(550);
    const [url, init] = transport.mock.calls[0]!;
    expect(String(url)).toBe('https://stg-loan-engine.theseedfi.com/scoring/api/v1/seed-score/calculate');
    expect((init?.headers as Record<string, string>)['x-api-key']).toBe('synthetic');
  });
});
