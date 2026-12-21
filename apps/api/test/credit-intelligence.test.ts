import { describe, expect, it, vi } from 'vitest';
import { PericulumInsightsClient, SeedFiSeedScoreClient, periculumBusinessPayload, parsePericulumBusinessAnalytics, stagingPericulumClient } from '../src/integrations/credit-intelligence.js';

describe('credit intelligence provider adapters (offline unit tests)', () => {
  it('refuses non-HTTPS destinations', () => {
    expect(() => new SeedFiSeedScoreClient({ endpoint: 'http://example.org/score', apiKey: 'test', authHeader: 'x-api-key' })).toThrow(/HTTPS/);
    expect(() => new PericulumInsightsClient({ authUrl: 'http://example.org/token', baseUrl: 'https://example.org', clientId: 'a', clientSecret: 'b' })).toThrow(/HTTPS/);
  });
  it('does not send customer data without consent and staging approval', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const seed = new SeedFiSeedScoreClient({ endpoint: 'https://seed.example.org/test', apiKey: 'test', authHeader: 'x-api-key', transport: fetchMock });
    await expect(seed.requestSeedScore({ bvn: 'synthetic' }, { consentRecorded: false, stagingApproved: true })).rejects.toThrow(/consent/);
    const periculum = new PericulumInsightsClient({ authUrl: 'https://auth.example.org/token', baseUrl: 'https://api.example.org', clientId: 'id', clientSecret: 'secret', transport: fetchMock });
    await expect(periculum.businessTransactionAnalytics({ transactions: [] }, { consentRecorded: true, stagingApproved: false })).rejects.toThrow(/consent/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('handles Periculum OAuth token exchange then analytics request', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'synthetic-token', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ average_monthly_credits: 42 }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = new PericulumInsightsClient({ authUrl: 'https://auth.example.org/token', baseUrl: 'https://api.example.org', clientId: 'id', clientSecret: 'secret', transport: fetchMock });
    expect(await client.businessTransactionAnalytics({ output: { transactions: [] } }, { consentRecorded: true, stagingApproved: true })).toEqual({ average_monthly_credits: 42 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/statements/transaction-analytics');
  });
  it('reports provider failures without returning response bodies or credentials', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('secret provider diagnostic', { status: 403 }));
    const seed = new SeedFiSeedScoreClient({ endpoint: 'https://seed.example.org/score', apiKey: 'do-not-log-me', authHeader: 'x-api-key', transport: fetchMock });
    const result = await seed.requestSeedScore({ synthetic: true }, { consentRecorded: true, stagingApproved: true }).catch((e: Error) => e.message);
    expect(result).toContain('HTTP 403');
    expect(result).not.toContain('do-not-log-me');
    expect(result).not.toContain('secret provider diagnostic');
  });
  it('normalises Periculum business transactions and rejects unsafe or empty records', () => {
    const payload = periculumBusinessPayload('DEMO-CUSTOMER', [{
      transactionDate: '2026-11-01T00:00:00', details: 'Sample merchant payment',
      amount: 2345.50, type: 'debit',
    }]);
    expect(payload.output.customerType).toBe('BUSINESS');
    expect(payload.output.transactions[0]?.amount).toBe(2345.50);
    expect(() => periculumBusinessPayload('DEMO', [])).toThrow();
    expect(() => periculumBusinessPayload('DEMO', [{
      transactionDate: '2026-11-01T00:00:00', details: 'Invalid', amount: -200, type: 'credit',
    }])).toThrow();
  });

  it('accepts provider financial metrics but refuses unverified responses', () => {
    const out = parsePericulumBusinessAnalytics({
      average_monthly_credits: 250000, average_monthly_debits: 110000,
      total_credit_turnover: 1000000, total_debit_turnover: 440000,
      no_transacting_months: 4, uuid: 'test-provider-reference',
    });
    expect(out.averageMonthlyCredits).toBe(250000);
    expect(out.monthsAnalysed).toBe(4);
    expect(out.decisionEligible).toBe(false);
    expect(() => parsePericulumBusinessAnalytics({ message: 'pending', data: [] })).toThrow(/expected financial metrics/);
  });

  it('does not activate Periculum with legacy API key alone or production credentials', () => {
    const config = {
      APP_ENV: 'staging', PERICULUM_API_KEY: 'legacy-credential',
      PERICULUM_STAGING_APPROVED: 'true',
      PERICULUM_BASE_URL: 'https://api.insights-periculum.io',
      PERICULUM_AUTH_URL: 'https://auth.insights-periculum.io/token',
    };
    expect(stagingPericulumClient(config)).toBeNull();
    expect(stagingPericulumClient({ ...config, APP_ENV: 'production',
      PERICULUM_CLIENT_ID: 'id', PERICULUM_CLIENT_SECRET: 'secret' })).toBeNull();
    expect(stagingPericulumClient({ ...config, PERICULUM_CLIENT_ID: 'id',
      PERICULUM_CLIENT_SECRET: 'secret' })).toBeInstanceOf(PericulumInsightsClient);
  });

});
