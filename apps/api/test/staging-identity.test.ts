import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MockIdentity } from '../src/integrations/mocks.js';
import { SandboxFirstIdentity, realBvnChecksEnabled } from '../src/integrations/staging-identity.js';
import { normaliseProviderDate, parsePericulumBvn } from '../src/integrations/credit-intelligence.js';
import { abcClient, db, getApp, type Client } from './helpers.js';

// Values only; none of these is a real person. Shape from Periculum "1) Validate BVN Response".
const REAL_LIKE_BVN = '31234567890';
const periculumRecord = {
  bvn: '31*******90', firstName: 'Adaeze', middleName: 'Ngozi', lastName: 'Okafor', dateOfBirth: '1992-08-17',
  phoneNumber1: '08000000000', residentialAddress: 'not to be kept', photo: 'base64-not-to-be-kept', uuid: 'abc12345-0000-4000-8000-000000000001',
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const ENABLED = {
  APP_ENV: 'staging', PERICULUM_STAGING_APPROVED: 'true', PERICULUM_REAL_STAGING_APPROVED: 'true',
  PERICULUM_CLIENT_ID: 'test-id', PERICULUM_CLIENT_SECRET: 'test-secret',
  PERICULUM_AUTH_URL: 'https://insightsb2b.auth-periculum.app/realms/prod/protocol/openid-connect/token',
  PERICULUM_BASE_URL: 'https://api.insights-periculum.io',
} as NodeJS.ProcessEnv;

describe('Periculum BVN parsing', () => {
  it('keeps only name and date of birth', () => {
    const r = parsePericulumBvn(periculumRecord)!;
    expect(r).toEqual({ fullName: 'Adaeze Ngozi Okafor', dateOfBirth: '1992-08-17', reference: periculumRecord.uuid });
    expect(JSON.stringify(r)).not.toMatch(/photo|address|0800/i);
    expect(parsePericulumBvn({ firstName: 'Only' })).toBeNull();
  });
  it('normalises the date formats Periculum uses', () => {
    expect(normaliseProviderDate('1990-01-01')).toBe('1990-01-01');
    expect(normaliseProviderDate('15/03/1993')).toBe('1993-03-15');
    expect(normaliseProviderDate('31-DEC-2022')).toBe('2022-12-31');
    expect(normaliseProviderDate('soon')).toBeUndefined();
  });
});

describe('Sandbox-first identity adapter', () => {
  afterEach(() => vi.restoreAllMocks());
  it('needs staging, both Periculum approvals and credentials', () => {
    expect(realBvnChecksEnabled(ENABLED)).toBe(true);
    expect(realBvnChecksEnabled({ ...ENABLED, PERICULUM_REAL_STAGING_APPROVED: 'false' })).toBe(false);
    expect(realBvnChecksEnabled({ ...ENABLED, APP_ENV: 'production' })).toBe(false);
    expect(realBvnChecksEnabled({ ...ENABLED, PERICULUM_CLIENT_SECRET: '' })).toBe(false);
  });
  it('keeps demo BVNs on the sandbox even when real checks are on, and sends nothing', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const a = new SandboxFirstIdentity(new MockIdentity(), ENABLED);
    expect(await a.lookupBvn('22287654321')).toMatchObject({ found: true, record: { fullName: 'Hauwa Garba' } });
    await expect(a.lookupBvn('22299999999')).rejects.toThrow(/unavailable/);
    expect(spy).not.toHaveBeenCalled();
  });
  it('treats other BVNs exactly as before (not found) when real checks are off, and sends nothing', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const a = new SandboxFirstIdentity(new MockIdentity(), { ...ENABLED, PERICULUM_REAL_STAGING_APPROVED: undefined });
    expect(await a.lookupBvn(REAL_LIKE_BVN)).toMatchObject({ found: false });
    expect(spy).not.toHaveBeenCalled();
  });
  it('checks other BVNs with Periculum when enabled: OAuth token, then the documented endpoint', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345', expires_in: 300 }))
      .mockResolvedValueOnce(json(periculumRecord));
    const r = await new SandboxFirstIdentity(new MockIdentity(), ENABLED).lookupBvn(REAL_LIKE_BVN);
    expect(r).toMatchObject({ found: true, record: { fullName: 'Adaeze Ngozi Okafor', dateOfBirth: '1992-08-17' }, source: { mode: 'LIVE' } });
    expect(String(spy.mock.calls[0]![0])).toBe(ENABLED.PERICULUM_AUTH_URL);
    expect(String(spy.mock.calls[1]![0])).toBe('https://api.insights-periculum.io/verify/bvn/prevalidate');
    expect(JSON.parse(String(spy.mock.calls[1]![1]?.body))).toEqual({ bvn: REAL_LIKE_BVN });
    expect((spy.mock.calls[1]![1]?.headers as Record<string, string>).authorization).toBe('Bearer tok-12345');
  });
  it('reports an unknown BVN as not found, and a Periculum outage as unavailable', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345' })).mockResolvedValueOnce(json({ message: 'no record' }, 404));
    expect(await new SandboxFirstIdentity(new MockIdentity(), ENABLED).lookupBvn(REAL_LIKE_BVN)).toMatchObject({ found: false, detail: 'PERICULUM_HTTP_404:no record' });
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345' }))
      .mockResolvedValueOnce(json({ title: `Insufficient wallet balance for BVN ${REAL_LIKE_BVN}` }, 400));
    const bad = await new SandboxFirstIdentity(new MockIdentity(), ENABLED).lookupBvn(REAL_LIKE_BVN);
    expect(bad.detail).toBe('PERICULUM_HTTP_400:Insufficient wallet balance for BVN #');
    expect(JSON.stringify(bad)).not.toContain(REAL_LIKE_BVN);
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345' }))
      .mockResolvedValueOnce(json({ status: true, message: 'ok', data: { first_name: 'Secret', surname: 'Person', dob: '1990-01-01' } }));
    const odd = await new SandboxFirstIdentity(new MockIdentity(), ENABLED).lookupBvn(REAL_LIKE_BVN);
    expect(odd).toMatchObject({ found: false, detail: 'PERICULUM_UNRECOGNISED:status,message,data{first_name,surname,dob}' });
    expect(JSON.stringify(odd)).not.toMatch(/Secret|Person|1990/);
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345' })).mockResolvedValueOnce(json({}, 503));
    await expect(new SandboxFirstIdentity(new MockIdentity(), ENABLED).lookupBvn(REAL_LIKE_BVN)).rejects.toThrow(/HTTP 503/);
  });
});

describe('Identity verification with a real BVN on staging', () => {
  let a: FastifyInstance, abc: Client, customerId: string, partyId: string | undefined;
  const saved = { ...process.env };
  beforeAll(async () => {
    a = await getApp();
    abc = await abcClient(a);
    customerId = (await abc.get('/api/auth/me')).body.data.customer.id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    // Remove the test person so other suites see ABC's promoters unchanged.
    if (partyId) await db().query('UPDATE business_party SET deleted_at=now() WHERE id=$1', [partyId]);
    for (const k of Object.keys(ENABLED)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  it('verifies the BVN through Periculum, records it as LIVE, and keeps demo BVNs on the sandbox', async () => {
    Object.assign(process.env, ENABLED);
    const p = await abc.post(`/api/customers/${customerId}/parties`, { partyType: 'KEY_EXECUTIVE', fullName: 'Adaeze Okafor', designation: 'Tester' });
    partyId = p.body.data.id ?? p.body.data.partyId;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ access_token: 'tok-12345' })).mockResolvedValueOnce(json(periculumRecord));
    const r = await abc.post(`/api/customers/${customerId}/parties/${partyId}/identity/verify`,
      { consent: true, bvn: REAL_LIKE_BVN, nin: '10000000001', dateOfBirth: '1992-08-17' });
    expect(r.status).toBe(200);
    const bvnRow = (await db().query(`SELECT status, provider, provider_mode, record_enc FROM identity_verification WHERE party_id=$1 AND kind='BVN' ORDER BY created_at DESC LIMIT 1`, [partyId!])).rows[0];
    expect(bvnRow).toMatchObject({ status: 'VERIFIED', provider_mode: 'LIVE', provider: 'Periculum BVN validation (staging)' });
    // The real-applicant SeedFi route requires exactly this: a VERIFIED BVN row for the party.
    const ninRow = (await db().query(`SELECT provider_mode FROM identity_verification WHERE party_id=$1 AND kind='NIN' ORDER BY created_at DESC LIMIT 1`, [partyId])).rows[0];
    expect(ninRow.provider_mode).toBe('SANDBOX');
  });
});
