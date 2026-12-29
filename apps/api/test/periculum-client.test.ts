import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PericulumInsightsClient, classifyPericulum, stagingPericulumClient, periculumLog, syntheticPericulumStatement, syntheticPericulumStatementPdf } from '../src/integrations/credit-intelligence.js';

const SECRET = 'super-secret-value-xyz';
const TOKEN = 'eyJ.token-abc-123';
const BVN = '22211122233'; // Credit360 sandbox identity, not a real person
const json = (b: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...headers } });
const empty = (status: number, headers: Record<string, string> = {}) => new Response('', { status, headers });
const tokenOk = (t = TOKEN, expires = 300) => json({ access_token: t, expires_in: expires, token_type: 'Bearer' });
const client = (transport: typeof fetch) => new PericulumInsightsClient({
  authUrl: 'https://insightsb2b.auth-periculum.app/realms/prod/protocol/openid-connect/token',
  baseUrl: 'https://api.insights-periculum.io', clientId: 'insights-sterlingbankng-api', clientSecret: SECRET, transport,
});
const ok = { consentRecorded: true, stagingApproved: true };
let logs: string[] = [];
const originalSink = periculumLog.sink;
beforeEach(() => { logs = []; periculumLog.sink = (l) => logs.push(l); });
afterEach(() => { periculumLog.sink = originalSink; vi.useRealTimers(); });
const parsedLogs = () => logs.map((l) => JSON.parse(l));

describe('Periculum client: authentication', () => {
  it('1. signs in with client credentials (form-encoded) and sends the Bearer token', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(json({ firstName: 'A', lastName: 'B' }));
    await client(t).validateBvn(BVN, ok);
    const [authUrl, authInit] = t.mock.calls[0]!;
    expect(String(authUrl)).toBe('https://insightsb2b.auth-periculum.app/realms/prod/protocol/openid-connect/token');
    const form = new URLSearchParams(String(authInit?.body));
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('client_id')).toBe('insights-sterlingbankng-api');
    expect((t.mock.calls[1]![1]?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  });
  it('2. refreshes an expired or revoked token once on HTTP 401, then succeeds', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk('old-token')).mockResolvedValueOnce(empty(401))
      .mockResolvedValueOnce(tokenOk('new-token')).mockResolvedValueOnce(json({ firstName: 'A', lastName: 'B' }));
    await expect(client(t).validateBvn(BVN, ok)).resolves.toMatchObject({ firstName: 'A' });
    expect((t.mock.calls[3]![1]?.headers as Record<string, string>).authorization).toBe('Bearer new-token');
    expect(t).toHaveBeenCalledTimes(4);
  });
  it('2b. reuses a valid token and fetches a new one after it expires', async () => {
    vi.useFakeTimers();
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk('first', 120)).mockResolvedValueOnce(json({ a: 1 })).mockResolvedValueOnce(json({ a: 2 }))
      .mockResolvedValueOnce(tokenOk('second', 120)).mockResolvedValueOnce(json({ a: 3 }));
    const c = client(t);
    await c.getStatement(1, ok); await c.getStatement(1, ok);
    vi.advanceTimersByTime(61_000);
    await c.getStatement(1, ok);
    expect(t.mock.calls.filter(([u]) => String(u).includes('openid-connect')).length).toBe(2);
    expect((t.mock.calls[4]![1]?.headers as Record<string, string>).authorization).toBe('Bearer second');
  });
  it('9. reports invalid credentials clearly, without logging the secret', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ error: 'unauthorized_client', error_description: 'Invalid client or Invalid client credentials' }, 400));
    await expect(client(t).validateBvn(BVN, ok)).rejects.toThrow('OAuth sign-in refused (HTTP 400): unauthorized_client: Invalid client or Invalid client credentials');
    expect(parsedLogs()[0]).toMatchObject({ path: 'oauth/token', status: 400, classification: 'INVALID_CREDENTIALS', body: 'unauthorized_client: Invalid client or Invalid client credentials' });
    expect(logs.join()).not.toContain(SECRET);
  });
});

describe('Periculum settings', () => {
  it('trims stray spaces and line breaks from pasted credentials, and logs only that it did', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ error: 'invalid_client', error_description: 'Invalid client credentials' }, 400));
    const c = stagingPericulumClient({ APP_ENV: 'staging', PERICULUM_STAGING_APPROVED: 'true', PERICULUM_CLIENT_ID: ' insights-sterlingbankng-api ',
      PERICULUM_CLIENT_SECRET: `${SECRET}\n`, PERICULUM_AUTH_URL: 'https://insightsb2b.auth-periculum.app/realms/prod/protocol/openid-connect/token',
      PERICULUM_BASE_URL: 'https://api.insights-periculum.io' } as NodeJS.ProcessEnv, t)!;
    await expect(c.getStatement(1, ok)).rejects.toThrow('invalid_client: Invalid client credentials');
    const form = new URLSearchParams(String(t.mock.calls[0]![1]?.body));
    expect(form.get('client_id')).toBe('insights-sterlingbankng-api');
    expect(form.get('client_secret')).toBe(SECRET);
    expect(parsedLogs()[0]).toMatchObject({ clientId: 'insights-sterlingbankng-api', whitespaceTrimmed: { clientId: true, clientSecret: true },
      secretHints: { sameAsWebhookSecret: false, looksLikeOAuthClientSecret: false } });
    expect(logs.join()).not.toContain(SECRET);
  });
});

it('flags (yes/no only) a client secret that equals the webhook encryption key', async () => {
  const t = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ error: 'unauthorized_client', error_description: 'Invalid client secret' }, 401));
  const KEY = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  const c = stagingPericulumClient({ APP_ENV: 'staging', PERICULUM_STAGING_APPROVED: 'true', PERICULUM_CLIENT_ID: 'insights-sterlingbankng-api',
    PERICULUM_CLIENT_SECRET: KEY, PERICULUM_WEBHOOK_SECRET: KEY, PERICULUM_AUTH_URL: 'https://insightsb2b.auth-periculum.app/realms/prod/protocol/openid-connect/token',
    PERICULUM_BASE_URL: 'https://api.insights-periculum.io' } as NodeJS.ProcessEnv, t)!;
  await expect(c.getStatement(1, ok)).rejects.toThrow('Invalid client secret');
  expect(parsedLogs()[0].secretHints).toEqual({ sameAsWebhookSecret: true, looksLikeOAuthClientSecret: true });
  expect(logs.join()).not.toContain(KEY);
});

describe('Periculum client: request contracts', () => {
  it('3. BVN prevalidation: POST /verify/bvn/prevalidate with JSON {"bvn"}', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(json({ firstName: 'A', lastName: 'B' }));
    await client(t).validateBvn(BVN, ok);
    const [u, i] = t.mock.calls[1]!;
    expect(String(u)).toBe('https://api.insights-periculum.io/verify/bvn/prevalidate');
    expect(i?.method).toBe('POST');
    expect((i?.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(JSON.parse(String(i?.body))).toEqual({ bvn: BVN });
    await expect(client(t).validateBvn('123', ok)).rejects.toThrow(/11-digit/);
  });
  it('5. statement analytics: POST /statements/analytics?format=periculum&statementType=business with the JSON statement', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(json({ key: 1 }));
    const st = syntheticPericulumStatement('2026-11-01');
    await client(t).statementAnalytics(st, 'business', { ...ok, consentRecorded: false, syntheticApproved: true });
    const [u, i] = t.mock.calls[1]!;
    const url = new URL(String(u));
    expect(url.pathname).toBe('/statements/analytics');
    expect(Object.fromEntries(url.searchParams)).toEqual({ format: 'periculum', statementType: 'business' });
    const body = JSON.parse(String(i?.body));
    expect(body.statementName).toMatch(/synthetic/i);
    expect(body.transactions[0]).toEqual({ date: '6/2/2026', description: expect.any(String), balance: expect.any(Number), amount: expect.any(Number), type: 'Credit' });
  });
  it('7. PDF upload: PUT /statements as multipart (File, Password, statementType), boundary left to fetch', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(json({ key: 77, processingStatus: 'UPLOADED' }));
    const syn = syntheticPericulumStatementPdf('2026-11-01');
    await client(t).uploadStatementPdf(syn.pdf, syn.fileName, 'BUSINESS', { ...ok, consentRecorded: false, syntheticApproved: true });
    const [u, i] = t.mock.calls[1]!;
    expect(String(u)).toBe('https://api.insights-periculum.io/statements');
    expect(i?.method).toBe('PUT');
    expect((i?.headers as Record<string, string>)['content-type']).toBeUndefined();
    const form = i?.body as FormData;
    expect([...form.keys()].sort()).toEqual(['File', 'Password', 'statementType']);
    expect((form.get('File') as File).type).toBe('application/pdf');
    await expect(client(t).uploadStatementPdf(Buffer.from('not a pdf'), 'x.pdf', 'BUSINESS', ok)).rejects.toThrow(/must be a PDF/);
  });
});

describe('Periculum client: errors and diagnostics', () => {
  it('11. an empty HTTP 400 is reported as such, with content type and provider request ID logged', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(empty(400, { 'x-request-id': 'req-123abc' }));
    await expect(client(t).validateBvn(BVN, ok)).rejects.toThrow('Periculum: Provider request failed (HTTP 400): empty body [ref req-123abc]');
    const d = parsedLogs().find((l) => l.path === '/verify/bvn/prevalidate');
    expect(d).toMatchObject({ event: 'periculum_call', method: 'POST', status: 400, classification: 'BAD_REQUEST', body: '(empty body)', requestId: 'req-123abc' });
    expect(typeof d.durationMs).toBe('number');
    expect(d).toHaveProperty('env');
  });
  it('4/6. provider error messages are kept (digits masked) for BVN and statement calls', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(json({ message: `BVN ${BVN} not found` }, 404))
      .mockResolvedValueOnce(json({ title: 'One or more validation errors occurred.' }, 400));
    const c = client(t);
    await expect(c.validateBvn(BVN, ok)).rejects.toThrow('(HTTP 404): BVN # not found');
    await expect(c.statementAnalytics(syntheticPericulumStatement('2026-11-01'), 'business', ok)).rejects.toThrow('(HTTP 400): One or more validation errors occurred.');
    expect(logs.join()).not.toContain(BVN);
  });
  it('10. missing API permissions (HTTP 403) are classified as PERMISSION_DENIED', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(json({ message: 'Client not permitted' }, 403));
    await expect(client(t).getStatement(5, ok)).rejects.toThrow('(HTTP 403): Client not permitted');
    expect(parsedLogs().find((l) => l.path === '/statements/{key}')).toMatchObject({ status: 403, classification: 'PERMISSION_DENIED' });
  });
  it('8. a provider timeout is reported as a timeout and logged', async () => {
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk()).mockRejectedValueOnce(abortErr);
    await expect(client(t).validateBvn(BVN, ok)).rejects.toThrow(/timed out/);
    expect(parsedLogs().find((l) => l.path === '/verify/bvn/prevalidate')).toMatchObject({ status: null, classification: 'TIMEOUT' });
  });
  it('never logs the token, the secret, a BVN or a successful response body', async () => {
    const t = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(json({ firstName: 'Secret', lastName: 'Person', bvn: BVN }));
    await client(t).validateBvn(BVN, ok);
    const all = logs.join('\n');
    for (const s of [TOKEN, SECRET, BVN, 'Secret', 'Person']) expect(all).not.toContain(s);
  });
  it('classifies statuses', () => {
    expect([200, 400, 401, 403, 404, 422, 429, 503].map(classifyPericulum)).toEqual(['OK', 'BAD_REQUEST', 'UNAUTHORISED', 'PERMISSION_DENIED', 'NOT_FOUND', 'REJECTED', 'RATE_LIMITED', 'PROVIDER_ERROR']);
  });
});
