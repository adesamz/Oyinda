import { describe, expect, it } from 'vitest';
import { providerReadiness } from '../integrations/provider-readiness.js';

describe('SeedFi and Periculum readiness', () => {
  it('does not treat configured standalone keys as tested connections', () => {
    const states = providerReadiness({ SEEDFI_API_KEY: 'test-seedfi', PERICULUM_API_KEY: 'test-periculum' });
    expect(states[0]).toMatchObject({ provider: 'SeedFi', credentialPresent: true, endpointConfigured: false, status: 'AWAITING_CONTRACT' });
    expect(states[1]).toMatchObject({ provider: 'Periculum', credentialPresent: true, endpointConfigured: false, status: 'AWAITING_CONTRACT' });
  });

  it('requires OAuth credential pair and HTTPS endpoints for Periculum auth readiness', () => {
    const states = providerReadiness({
      PERICULUM_CLIENT_ID: 'test-id', PERICULUM_CLIENT_SECRET: 'test-secret',
      PERICULUM_BASE_URL: 'https://sandbox.example.test',
      PERICULUM_AUTH_URL: 'https://sandbox.example.test/token',
    });
    expect(states[1]).toMatchObject({ status: 'READY_FOR_AUTH_TEST', endpointConfigured: true });
  });

  it('refuses insecure endpoint URLs', () => {
    const states = providerReadiness({
      SEEDFI_API_KEY: 'test',
      SEEDFI_BASE_URL: 'http://example.com',
      PERICULUM_API_KEY: 'test',
      PERICULUM_AUTH_URL: 'https://username:password@example.com/token',
      PERICULUM_BASE_URL: 'https://example.com',
    });
    expect(states[0]?.endpointConfigured).toBe(false);
    expect(states[1]?.endpointConfigured).toBe(false);
  });
});
