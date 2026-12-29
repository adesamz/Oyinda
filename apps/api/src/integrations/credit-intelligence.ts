import { z } from 'zod';
import { IntegrationError } from './types.js';

/**
 * Server-only transports for staged SeedFi/Periculum integration.
 * Production remains disabled until tenant-specific contracts and consent are approved.
 * NEVER pass API keys, tokens, raw BVNs or transaction bodies to logs.
 */
const httpsEndpoint = (value: string): URL => {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash)
    throw new Error('Provider endpoint must be an HTTPS URL without embedded credentials');
  return url;
};
type Transport = typeof fetch;
const httpJson = async (name: string, url: URL, init: RequestInit, transport: Transport, timeoutMs = 12000): Promise<unknown> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await transport(url, { ...init, signal: controller.signal, redirect: 'error', cache: 'no-store' });
    if (!response.ok) throw new IntegrationError(name, `Provider request failed (HTTP ${response.status})`, response.status === 429 || response.status >= 500);
    const data: unknown = await response.json();
    // Reject unexpected top-level responses rather than blindly trusting a third party.
    if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new IntegrationError(name, 'Unexpected JSON response format', false);
    return data;
  } catch (error) {
    if (error instanceof IntegrationError) throw error;
    throw new IntegrationError(name, error instanceof Error && error.name === 'AbortError' ? 'Request timed out' : 'Provider request could not be completed');
  } finally {
    clearTimeout(timeout);
  }
};

const TokenResponse = z.object({ access_token: z.string().min(5), token_type: z.string().optional(), expires_in: z.coerce.number().positive().optional() }).passthrough();

/**
 * Periculum Insights uses OAuth 2 client_credentials. Caller must supply the
 * vendor-confirmed token URL and staging base URL; no guessed route is used.
 */
export class PericulumInsightsClient {
  private token: { value: string; expiresAt: number } | null = null;
  private authUrl: URL;
  private baseUrl: URL;
  constructor(private options: { authUrl: string; baseUrl: string; clientId: string; clientSecret: string; transport?: Transport; trimmed?: { clientId: boolean; clientSecret: boolean }; secretHints?: { sameAsWebhookSecret: boolean; looksLikeOAuthClientSecret: boolean } }) {
    this.authUrl = httpsEndpoint(options.authUrl);
    this.baseUrl = httpsEndpoint(options.baseUrl);
    if (!options.clientId || !options.clientSecret) throw new Error('Periculum Insights OAuth client credentials required');
  }
  private async accessToken(force = false) {
    if (!force && this.token && Date.now() < this.token.expiresAt) return this.token.value;
    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let res: Response; let text: string;
    try {
      res = await (this.options.transport ?? fetch)(this.authUrl, { method: 'POST', redirect: 'error', cache: 'no-store', signal: controller.signal,
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.options.clientId, client_secret: this.options.clientSecret }).toString() });
      text = await res.text();
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'AbortError';
      logPericulum({ method: 'POST', path: 'oauth/token', status: null, durationMs: Date.now() - t0, classification: timedOut ? 'TIMEOUT' : 'NETWORK' });
      throw new IntegrationError('Periculum', timedOut ? 'OAuth sign-in timed out' : 'OAuth sign-in could not be completed');
    } finally { clearTimeout(timer); }
    if (!res.ok) {
      // OAuth error replies (RFC 6749 §5.2) carry only an error code and description: safe to record.
      let code = '', description = '';
      try { const o = JSON.parse(text) as Record<string, unknown>; code = String(o.error ?? '').slice(0, 60); description = String(o.error_description ?? '').slice(0, 160); } catch { /* not JSON */ }
      const clean = (t: string) => t.replace(/\d{6,}/g, '#').replace(/[^\w .,:;()'#/-]/g, ' ').trim();
      const classification = res.status === 400 || res.status === 401 ? 'INVALID_CREDENTIALS' : 'TOKEN_UNAVAILABLE';
      logPericulum({ method: 'POST', path: 'oauth/token', status: res.status, durationMs: Date.now() - t0, classification,
        contentType: res.headers?.get?.('content-type') ?? null, body: [clean(code), clean(description)].filter(Boolean).join(': ') || (text.trim() ? '(unreadable)' : '(empty body)'),
        // Public identifier only (never the secret), plus whether stray whitespace was removed from either setting.
        clientId: this.options.clientId.replace(/[^\w.-]/g, '').slice(0, 80), authHost: this.authUrl.host + this.authUrl.pathname,
        whitespaceTrimmed: this.options.trimmed ?? { clientId: false, clientSecret: false },
        ...(this.options.secretHints ? { secretHints: this.options.secretHints } : {}) });
      const reason = [clean(code), clean(description)].filter(Boolean).join(': ');
      throw new IntegrationError('Periculum', `OAuth sign-in refused (HTTP ${res.status})${reason ? `: ${reason}` : ''}`, res.status === 429 || res.status >= 500);
    }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { raw = null; }
    const parsed = TokenResponse.safeParse(raw);
    if (!parsed.success) throw new IntegrationError('Periculum', 'OAuth response did not contain a valid access token', false);
    logPericulum({ method: 'POST', path: 'oauth/token', status: res.status, durationMs: Date.now() - t0, classification: 'OK' });
    this.token = { value: parsed.data.access_token, expiresAt: Date.now() + Math.max(0, (parsed.data.expires_in ?? 300) - 60) * 1000 };
    return this.token.value;
  }
  /**
   * The single path for every Periculum API call: fixed origin, Bearer token, timeout, one retry with a fresh token on
   * HTTP 401, and a safe diagnostic log line (no secrets, tokens, BVNs or customer data). Errors keep the status, a short
   * digit-masked provider message (or "empty body") and Periculum's request ID.
   */
  private async call(method: 'GET' | 'POST' | 'PUT', path: string, opts: { json?: unknown; form?: FormData; query?: Record<string, string>; timeoutMs?: number } = {}): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl.origin) throw new Error('Invalid Periculum endpoint');
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const logPath = url.pathname.replace(/\/\d+(?=\/|$)/g, '/{key}') + (opts.query ? `?${Object.keys(opts.query).join('&')}` : '');
    const attempt = async (bearer: string) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60000);
      const t0 = Date.now();
      try {
        const headers: Record<string, string> = { authorization: `Bearer ${bearer}`, accept: 'application/json' };
        if (opts.json !== undefined) headers['content-type'] = 'application/json';
        // For multipart, fetch sets the content type and boundary itself.
        const res = await (this.options.transport ?? fetch)(url, { method, redirect: 'error', cache: 'no-store', signal: controller.signal, headers,
          body: opts.form ?? (opts.json === undefined ? undefined : JSON.stringify(opts.json)) });
        const text = await res.text();
        return { res, text, durationMs: Date.now() - t0 };
      } catch (error) {
        const timedOut = error instanceof Error && error.name === 'AbortError';
        logPericulum({ method, path: logPath, status: null, durationMs: Date.now() - t0, classification: timedOut ? 'TIMEOUT' : 'NETWORK' });
        throw new IntegrationError('Periculum', timedOut ? 'Request timed out' : 'Provider request could not be completed');
      } finally { clearTimeout(timer); }
    };
    let r = await attempt(await this.accessToken());
    if (r.res.status === 401) {
      logPericulum(diagnostic(method, logPath, r.res, r.text, r.durationMs));
      r = await attempt(await this.accessToken(true));
    }
    const d = diagnostic(method, logPath, r.res, r.text, r.durationMs);
    logPericulum(d);
    if (!r.res.ok) {
      const detail = providerMessage(r.text) || (r.text.trim() ? ': unreadable body' : ': empty body');
      throw new IntegrationError('Periculum', `Provider request failed (HTTP ${r.res.status})${detail}${d.requestId ? ` [ref ${d.requestId}]` : ''}`,
        r.res.status === 429 || r.res.status >= 500);
    }
    try { return JSON.parse(r.text); } catch { throw new IntegrationError('Periculum', 'Unexpected JSON response format', false); }
  }
  /** Identity Verification (Nigeria), BVN-First Flow step 1: POST /verify/bvn/prevalidate {"bvn"}. */
  async validateBvn(bvn: string, permission: { consentRecorded: boolean; stagingApproved: boolean }) {
    if (!permission.consentRecorded || !permission.stagingApproved) throw new IntegrationError('Periculum', 'Explicit customer consent and staging approval required', false);
    if (!/^\d{11}$/.test(bvn)) throw new IntegrationError('Periculum', 'A valid 11-digit BVN is required', false);
    const data = await this.call('POST', '/verify/bvn/prevalidate', { json: { bvn }, timeoutMs: 20000 });
    if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new IntegrationError('Periculum', 'Unexpected JSON response format', false);
    return data;
  }
  private async postJson(path: string, body: unknown, query?: Record<string, string>, timeoutMs = 60000): Promise<unknown> {
    return this.call('POST', path, { json: body, query, timeoutMs });
  }
  private async send(method: 'GET' | 'PUT', path: string, body?: FormData, timeoutMs = 90000): Promise<unknown> {
    return this.call(method, path, { form: body, timeoutMs });
  }
  /** Submit PDF statement: PUT /statements, multipart File, Password, statementType (as the Bank's ARAF integration does). */
  async uploadStatementPdf(pdf: Buffer, fileName: string, statementType: 'BUSINESS' | 'CONSUMER',
    permission: { consentRecorded: boolean; stagingApproved: boolean; syntheticApproved?: boolean }) {
    if (!permission.stagingApproved || (!permission.consentRecorded && !permission.syntheticApproved))
      throw new IntegrationError('Periculum', 'Explicit customer consent (or a synthetic test) and staging approval required', false);
    if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new IntegrationError('Periculum', 'Statement must be a PDF', false);
    const form = new FormData();
    form.append('File', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), fileName.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120));
    form.append('Password', '');
    form.append('statementType', statementType);
    return this.send('PUT', '/statements', form, 120000);
  }
  /** Get existing analysis: GET /statements/{statementKey} (processingStatus and analytics). */
  async getStatement(statementKey: number, permission: { consentRecorded: boolean; stagingApproved: boolean; syntheticApproved?: boolean }) {
    if (!permission.stagingApproved || (!permission.consentRecorded && !permission.syntheticApproved))
      throw new IntegrationError('Periculum', 'Explicit customer consent (or a synthetic test) and staging approval required', false);
    if (!Number.isInteger(statementKey) || statementKey <= 0) throw new IntegrationError('Periculum', 'A valid statement key is required', false);
    return this.send('GET', `/statements/${statementKey}`, undefined, 30000);
  }
  /** JSON Statement Analysis: POST /statements/analytics?format=periculum&statementType=business|consumer. */
  async statementAnalytics(statement: PericulumJsonStatement, statementType: 'business' | 'consumer',
    permission: { consentRecorded: boolean; stagingApproved: boolean; syntheticApproved?: boolean }) {
    if (!permission.stagingApproved || (!permission.consentRecorded && !permission.syntheticApproved))
      throw new IntegrationError('Periculum', 'Explicit customer consent (or a synthetic test) and staging approval required', false);
    return this.postJson('/statements/analytics', statement, { format: 'periculum', statementType }, 120000);
  }
  /** Generate Credit Score: POST /creditscore/{statementKey}. */
  async creditScore(statementKey: number, permission: { consentRecorded: boolean; stagingApproved: boolean; syntheticApproved?: boolean }) {
    if (!permission.stagingApproved || (!permission.consentRecorded && !permission.syntheticApproved))
      throw new IntegrationError('Periculum', 'Explicit customer consent (or a synthetic test) and staging approval required', false);
    if (!Number.isInteger(statementKey) || statementKey <= 0) throw new IntegrationError('Periculum', 'A valid statement key is required', false);
    return this.postJson(`/creditscore/${statementKey}`, undefined, undefined, 60000);
  }
  /** The published Insights API documents POST /statements/transaction-analytics. */
  async businessTransactionAnalytics(payload: unknown, permission: { consentRecorded: boolean; stagingApproved: boolean }) {
    if (!permission.consentRecorded || !permission.stagingApproved) throw new IntegrationError('Periculum', 'Explicit customer consent and staging approval required', false);
    const data = await this.call('POST', '/statements/transaction-analytics', { json: payload, timeoutMs: 15000 });
    if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new IntegrationError('Periculum', 'Unexpected JSON response format', false);
    return data;
  }
}

/** SeedFi route and auth scheme are deliberately required inputs, not assumptions. */
export class SeedFiSeedScoreClient {
  private url: URL;
  constructor(private options: { endpoint: string; apiKey: string; authHeader: string; authPrefix?: string; transport?: Transport }) {
    this.url = httpsEndpoint(options.endpoint);
    if (!options.apiKey || !/^(authorization|x-[a-z0-9-]+|api-key)$/i.test(options.authHeader))
      throw new Error('SeedFi credential and verified auth header are required');
  }
  async requestSeedScore(payload: unknown, permission: { consentRecorded: boolean; stagingApproved: boolean; syntheticApproved?: boolean }) {
    if (!permission.stagingApproved || (!permission.consentRecorded && !permission.syntheticApproved)) throw new IntegrationError('SeedFi', 'Explicit customer consent or approved synthetic fixture, plus staging approval, required', false);
    return httpJson('SeedFi', this.url, {
      method: 'POST',
      headers: { [this.options.authHeader]: `${this.options.authPrefix ?? ''}${this.options.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    }, this.options.transport ?? fetch);
  }
}


/** SeedFi Loan Engine Seed Score contract, adapted from AltBank's ARAF integration.
 * Endpoint: POST /scoring/api/v1/seed-score/calculate; auth: X-API-Key.
 * All scores remain advisory until Credit360-specific credit policy is approved.
 */
export type SeedFiApplicant = {
  customerId: string;
  firstName: string;
  lastName: string;
  bvn: string;
  dateOfBirth: string;
  phoneNumber: string;
  gender: 'male' | 'female';
  loanDurationMonths?: number;
};
export type SeedFiScore = {
  provider: 'SeedFi';
  reviewedScore: number;
  overallScore: number;
  hasCreditHistory: boolean | null;
  validUntil: string | null;
  isDummyData: boolean;
  components: Record<string, unknown>;
  decisionEligible: false;
};
const seedObject = (x: unknown): Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {};
const seedNumber = (x: unknown) => typeof x === 'number' ? x : typeof x === 'string' && /^\d+(?:\.\d+)?$/.test(x) ? Number(x) : NaN;
export function parseSeedFiScore(body: unknown): SeedFiScore {
  const outer = seedObject(body);
  const data = seedObject(outer.data ?? outer);
  const credit = seedObject(data.credit_score ?? data);
  const overall = seedNumber(credit.overall_seedfi_score);
  const reviewed = credit.reviewed_seedfi_score === undefined ? overall : seedNumber(credit.reviewed_seedfi_score);
  if (![overall, reviewed].every((s) => Number.isFinite(s) && s >= 280 && s <= 800))
    throw new IntegrationError('SeedFi', 'Seed Score response missing valid scores (280-800)', false);
  const components: Record<string, unknown> = {};
  for (const k of ['payment_history', 'depth_of_credit', 'open_credit', 'demographics']) {
    if (credit[k] !== null && typeof credit[k] === 'object') components[k] = credit[k];
  }
  const validity = credit.validity_date ?? data.validity_date;
  return {
    provider: 'SeedFi', reviewedScore: reviewed, overallScore: overall,
    hasCreditHistory: typeof credit.user_has_credit_history === 'boolean' ? credit.user_has_credit_history : null,
    validUntil: typeof validity === 'string' && /^\d{4}-\d{2}-\d{2}/.test(validity) ? validity.slice(0, 10) : null,
    isDummyData: credit.is_dummy_data === true || data.is_dummy_data === true,
    components,
    decisionEligible: false,
  };
}
export function seedFiRequestBody(input: SeedFiApplicant) {
  const clean = z.object({
    customerId: z.string().trim().min(1).max(100),
    firstName: z.string().trim().min(2).max(60),
    lastName: z.string().trim().min(2).max(60),
    bvn: z.string().regex(/^\d{11}$/),
    dateOfBirth: z.iso.date(),
    phoneNumber: z.string().regex(/^(?:0[789][01]\d{8}|\+234[789][01]\d{8})$/),
    gender: z.enum(['male', 'female']),
    loanDurationMonths: z.number().int().positive().max(360).optional(),
  }).parse(input);
  return {
    customer_id: clean.customerId,
    first_name: clean.firstName,
    last_name: clean.lastName,
    bvn: clean.bvn,
    date_of_birth: clean.dateOfBirth,
    phone_number: clean.phoneNumber.replace(/^\+234/, '0'),
    gender: clean.gender,
    ...(clean.loanDurationMonths ? { loan_duration_in_month: clean.loanDurationMonths } : {}),
  };
}
export async function requestSeedFiScore(
  client: SeedFiSeedScoreClient,
  input: SeedFiApplicant,
  permission: { consentRecorded: boolean; stagingApproved: boolean; syntheticApproved?: boolean },
): Promise<SeedFiScore> {
  const raw = await client.requestSeedScore(seedFiRequestBody(input), permission);
  return parseSeedFiScore(raw);
}
/** Construct staging-only client from server settings, never the production endpoint. */
export function stagingSeedFiClient(source: NodeJS.ProcessEnv = process.env, transport?: Transport): SeedFiSeedScoreClient | null {
  if (source.APP_ENV !== 'staging' || source.SEEDFI_STAGING_APPROVED !== 'true' || !source.SEEDFI_API_KEY) return null;
  const url = source.SEEDFI_BASE_URL ?? 'https://stg-loan-engine.theseedfi.com';
  const parsed = httpsEndpoint(url);
  if (parsed.origin !== 'https://stg-loan-engine.theseedfi.com' || parsed.pathname !== '/' || parsed.search)
    throw new Error('SeedFi staging host must be the approved SeedFi staging host');
  return new SeedFiSeedScoreClient({
    endpoint: new URL('/scoring/api/v1/seed-score/calculate', parsed).toString(),
    apiKey: source.SEEDFI_API_KEY,
    authHeader: 'x-api-key',
    transport,
  });
}

/** Published Periculum business transaction analytics payload (major NGN units).
 * The caller must use validated statements and an independent disclosure consent.
 */
export type PericulumTransaction = { transactionDate: string; details: string; amount: number; type: 'debit' | 'credit' };
export function periculumBusinessPayload(customerId: string, transactions: PericulumTransaction[]) {
  if (!customerId || !transactions.length || transactions.length > 10000) throw new IntegrationError('Periculum', 'Valid customer and 1-10,000 validated transactions required', false);
  return { output: { customerId, customerType: 'BUSINESS', transactions: transactions.map((t) => ({
    transactionDate: z.iso.datetime({ local: true }).parse(t.transactionDate),
    details: z.string().min(1).max(500).parse(t.details),
    amount: z.number().positive().finite().parse(t.amount),
    type: z.enum(['debit', 'credit']).parse(t.type),
  })) } };
}
export type PericulumAnalytics = {
 provider: 'Periculum'; averageMonthlyCredits: number; averageMonthlyDebits: number;
 totalCreditTurnover: number | null; totalDebitTurnover: number | null;
 monthsAnalysed: number | null; reference: string | null; decisionEligible: false;
};
export function parsePericulumBusinessAnalytics(raw: unknown): PericulumAnalytics {
  const data = seedObject(raw);
  const valid = (n: unknown): number | null => {
    const v = seedNumber(n);
    return Number.isFinite(v) && v >= 0 && v <= 1e16 ? v : null;
  };
  const credits = valid(data.average_monthly_credits), debits = valid(data.average_monthly_debits);
  if (credits === null || debits === null) throw new IntegrationError('Periculum', 'Provider analytics response missing expected financial metrics', false);
  const ref = data.uuid;
  return {
    provider: 'Periculum', averageMonthlyCredits: credits, averageMonthlyDebits: debits,
    totalCreditTurnover: valid(data.total_credit_turnover), totalDebitTurnover: valid(data.total_debit_turnover),
    monthsAnalysed: Number.isInteger(data.no_transacting_months) && Number(data.no_transacting_months) >= 0 ? Number(data.no_transacting_months) : null,
    reference: typeof ref === 'string' && /^[a-zA-Z0-9-]{6,80}$/.test(ref) ? ref : null,
    decisionEligible: false,
  };
}
/** Explicit staging opt-in; a legacy API key is NOT a substitute for OAuth credentials. */
export function stagingPericulumClient(source: NodeJS.ProcessEnv = process.env, transport?: Transport): PericulumInsightsClient | null {
  if (source.APP_ENV !== 'staging' || source.PERICULUM_STAGING_APPROVED !== 'true' ||
      !source.PERICULUM_CLIENT_ID || !source.PERICULUM_CLIENT_SECRET ||
      !source.PERICULUM_AUTH_URL || !source.PERICULUM_BASE_URL) return null;
  const auth = httpsEndpoint(source.PERICULUM_AUTH_URL), base = httpsEndpoint(source.PERICULUM_BASE_URL);
  if (auth.hostname === 'localhost' || base.hostname === 'localhost' ||
      auth.hostname.endsWith('.local') || base.hostname.endsWith('.local') ||
      auth.search || base.search || auth.hash || base.hash) throw new Error('Confirmed Periculum HTTPS tenant URLs required');
  // Copy-pasted credentials often carry spaces or line breaks, which the OAuth server rejects as invalid_client.
  const clientId = source.PERICULUM_CLIENT_ID.trim(), clientSecret = source.PERICULUM_CLIENT_SECRET.trim();
  return new PericulumInsightsClient({
    authUrl: auth.toString(), baseUrl: base.toString(), clientId, clientSecret, transport,
    trimmed: { clientId: clientId !== source.PERICULUM_CLIENT_ID, clientSecret: clientSecret !== source.PERICULUM_CLIENT_SECRET },
    // Yes/no hints only (never the values): a swapped encryption key is a common cause of "Invalid client secret".
    secretHints: {
      sameAsWebhookSecret: !!source.PERICULUM_WEBHOOK_SECRET && clientSecret === source.PERICULUM_WEBHOOK_SECRET.trim(),
      looksLikeOAuthClientSecret: /^[A-Za-z0-9]{32}$/.test(clientSecret),
    },
  });
}

/**
 * SeedFi-published staging personas (SeedFi Loan Engine API documentation v2.0, April 2026, §3.2).
 * The staging scoring service returns fixed responses for these BVNs without calling a live bureau,
 * so they count as synthetic even though the response carries no is_dummy_data flag.
 */
export const SEEDFI_PUBLISHED_SCORE_PERSONA_BVNS: ReadonlySet<string> = new Set([
  '12345654321', // Theodore Stone: clean, no history
  '09876567890', // Nathan Smith: clean, has history
  '12345678901', // John Doe: bad credit
  '98765432109', // Jane Doe: clean, no history
]);

/**
 * SeedFi-published staging bank-statement personas (same document, §4.5). The /fetch call for these
 * accounts populates SeedFi's database without contacting Mono or a bank. No Credit360 customer data is used.
 */
export const SEEDFI_STATEMENT_PERSONAS = {
  FULL_HISTORY: {
    label: 'SeedFi test customer A: 6 months of history',
    customerId: 'user-seed-full-history-000000000001',
    accountIdentifier: 'seed000000000000000000001',
    start: '2025-06-01', end: '2025-11-30',
    fullName: 'SEED USER FULL HISTORY',
  },
  SHORT_HISTORY: {
    label: 'SeedFi test customer B: only 4 months of history',
    customerId: 'user-seed-short-history-000000000002',
    accountIdentifier: 'seed000000000000000000002',
    start: '2025-06-01', end: '2025-09-30',
    fullName: 'SEED USER SHORT HISTORY',
  },
} as const;
export type SeedFiStatementPersona = keyof typeof SEEDFI_STATEMENT_PERSONAS;

const SEEDFI_STAGING_ORIGIN = 'https://stg-loan-engine.theseedfi.com';

/**
 * SeedFi statement analysis and affordability (documentation §4). Paths are fixed; only the
 * staging origin is accepted. Authenticated with X-API-Key (documented for service-to-service use).
 */
export class SeedFiAnalysisClient {
  private base: URL;
  constructor(private options: { baseUrl: string; apiKey: string; transport?: Transport }) {
    this.base = httpsEndpoint(options.baseUrl);
    if (!options.apiKey) throw new Error('SeedFi credential required');
  }
  private url(path: string, query?: Record<string, string>) {
    const url = new URL(path, this.base);
    if (url.origin !== this.base.origin) throw new Error('Invalid SeedFi endpoint');
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    return url;
  }
  private headers(json = false) {
    return { 'x-api-key': this.options.apiKey, accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}) };
  }
  private guard(permission: { syntheticApproved: boolean; stagingApproved: boolean; consentRecorded?: boolean }) {
    if (!permission.stagingApproved || (!permission.syntheticApproved && !permission.consentRecorded))
      throw new IntegrationError('SeedFi', 'Staging approval plus customer consent or a SeedFi synthetic persona is required', false);
  }
  /** §4.1: GET /analysis/api/v1/bank-statements/fetch (query parameters). */
  async fetchStatement(p: { provider: 'mono' | 'sterling'; accountIdentifier: string; start: string; end: string; customerId: string; loanAppId: string; organization: string },
    permission: { syntheticApproved: boolean; stagingApproved: boolean; consentRecorded?: boolean }) {
    this.guard(permission);
    return httpJson('SeedFi', this.url('/analysis/api/v1/bank-statements/fetch', {
      provider: p.provider, account_identifier: p.accountIdentifier, start: p.start, end: p.end,
      customer_id: p.customerId, loan_app_id: p.loanAppId, organization: p.organization,
    }), { method: 'GET', headers: this.headers() }, this.options.transport ?? fetch, 60000);
  }
  /** §4.2: POST /analysis/api/v1/bank-statements/analyze; all parameters in the query string. */
  async analyzeStatement(p: { provider: 'mono' | 'sterling'; accountIdentifier: string; start: string; end: string; customerId: string; fullName?: string; windowMonths?: number },
    permission: { syntheticApproved: boolean; stagingApproved: boolean; consentRecorded?: boolean }) {
    this.guard(permission);
    return httpJson('SeedFi', this.url('/analysis/api/v1/bank-statements/analyze', {
      customer_id: p.customerId, provider: p.provider, account_identifier: p.accountIdentifier, start: p.start, end: p.end,
      ...(p.fullName ? { user_full_name: p.fullName } : {}), analysis_window_months: String(p.windowMonths ?? 6),
    }), { method: 'POST', headers: this.headers() }, this.options.transport ?? fetch, 60000);
  }
  /** §4.4: POST /analysis/api/v1/statement-analysis/affordability/check (JSON body). */
  async checkAffordability(p: { loanAppId: string; customerId: string; analysisId: string; loanAmount: number; loanTermMonths: number; interestRate: number },
    permission: { syntheticApproved: boolean; stagingApproved: boolean; consentRecorded?: boolean }) {
    this.guard(permission);
    return httpJson('SeedFi', this.url('/analysis/api/v1/statement-analysis/affordability/check'), {
      method: 'POST', headers: this.headers(true),
      body: JSON.stringify({ loan_app_id: p.loanAppId, customer_id: p.customerId, analysis_id: p.analysisId,
        loan_amount: p.loanAmount, loan_term_months: p.loanTermMonths, interest_rate: p.interestRate, save: false, compat_mode: false }),
    }, this.options.transport ?? fetch, 60000);
  }
}
export function stagingSeedFiAnalysisClient(source: NodeJS.ProcessEnv = process.env, transport?: Transport): SeedFiAnalysisClient | null {
  if (source.APP_ENV !== 'staging' || source.SEEDFI_STAGING_APPROVED !== 'true' || !source.SEEDFI_API_KEY) return null;
  const parsed = httpsEndpoint(source.SEEDFI_BASE_URL ?? SEEDFI_STAGING_ORIGIN);
  if (parsed.origin !== SEEDFI_STAGING_ORIGIN || parsed.pathname !== '/' || parsed.search)
    throw new Error('SeedFi staging host must be the approved SeedFi staging host');
  return new SeedFiAnalysisClient({ baseUrl: parsed.toString(), apiKey: source.SEEDFI_API_KEY, transport });
}

export type SeedFiStatementAnalysis = {
  analysisId: string; averageMonthlyIncome: number; totalIncome: number; monthsFound: number | null;
  insufficientHistory: boolean; hasGamblingActivity: boolean; gamblingTransactionCount: number;
  message: string | null; decisionEligible: false;
};
const finiteMoney = (x: unknown) => { const n = seedNumber(x); return Number.isFinite(n) && n >= 0 && n <= 1e13 ? n : NaN; };
const UUIDISH = /^[0-9a-fA-F-]{8,64}$/;
export function parseSeedFiStatementAnalysis(body: unknown): SeedFiStatementAnalysis {
  const outer = seedObject(body);
  const d = seedObject(outer.data ?? outer);
  const id = d.analysis_id;
  const avg = finiteMoney(d.avg_total), total = finiteMoney(d.total_income);
  if (typeof id !== 'string' || !UUIDISH.test(id) || !Number.isFinite(avg) || !Number.isFinite(total))
    throw new IntegrationError('SeedFi', 'Statement analysis response missing analysis ID or income figures', false);
  const risk = seedObject(d.risk), period = seedObject(d.period);
  const months = Number(period.months);
  const gambling = Number(risk.gambling_transaction_count);
  return {
    analysisId: id, averageMonthlyIncome: avg, totalIncome: total,
    monthsFound: Number.isInteger(months) && months >= 0 && months <= 120 ? months : null,
    insufficientHistory: d.insufficient_history === true,
    hasGamblingActivity: risk.has_gambling_activity === true,
    gamblingTransactionCount: Number.isInteger(gambling) && gambling >= 0 ? gambling : 0,
    message: typeof d.message === 'string' ? d.message.slice(0, 500) : null,
    decisionEligible: false,
  };
}
export type SeedFiAffordability = {
  assessmentId: string | null; score: number; decision: 'approve' | 'review' | 'decline';
  dti: number | null; repaymentCapacity: number | null; suggestedLoanAmount: number | null; decisionEligible: false;
};
export function parseSeedFiAffordability(body: unknown): SeedFiAffordability {
  const outer = seedObject(body);
  const d = seedObject(outer.data ?? outer);
  const score = seedNumber(d.score);
  const decision = typeof d.decision === 'string' ? d.decision.toLowerCase() : '';
  if (!Number.isFinite(score) || score < 0 || score > 100 || !['approve', 'review', 'decline'].includes(decision))
    throw new IntegrationError('SeedFi', 'Affordability response missing a valid score (0-100) or decision', false);
  const opt = (x: unknown) => { const n = finiteMoney(x); return Number.isFinite(n) ? n : null; };
  const dti = seedNumber(d.dti);
  return {
    assessmentId: typeof d.assessment_id === 'string' && UUIDISH.test(d.assessment_id) ? d.assessment_id : null,
    score, decision: decision as SeedFiAffordability['decision'],
    dti: Number.isFinite(dti) && dti >= 0 && dti <= 100 ? dti : null,
    repaymentCapacity: opt(d.repayment_capacity), suggestedLoanAmount: opt(d.suggested_loan_amount),
    decisionEligible: false,
  };
}

const MONTHS: Record<string, string> = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
/** Normalise a provider date of birth (YYYY-MM-DD, DD/MM/YYYY or DD-MMM-YYYY) to YYYY-MM-DD, or undefined. */
export function normaliseProviderDate(x: unknown): string | undefined {
  if (typeof x !== 'string') return undefined;
  const v = x.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(v);
  if (m && MONTHS[m[2]!.toUpperCase()]) return `${m[3]}-${MONTHS[m[2]!.toUpperCase()]}-${m[1]}`;
  return undefined;
}
/**
 * Keep only what identity matching needs (name and date of birth) from Periculum's BVN record.
 * Photo, phone numbers, addresses, NIN and other attributes are deliberately discarded.
 */
export function parsePericulumBvn(raw: unknown): { fullName: string; dateOfBirth?: string; reference: string | null } | null {
  const outer = seedObject(raw);
  const d = seedObject(outer.data ?? outer);
  const part = (x: unknown) => typeof x === 'string' ? x.trim().slice(0, 80) : '';
  const fullName = [part(d.firstName), part(d.middleName), part(d.lastName)].filter(Boolean).join(' ');
  if (!part(d.firstName) || !part(d.lastName)) return null;
  const ref = d.uuid;
  return { fullName, dateOfBirth: normaliseProviderDate(d.dateOfBirth),
    reference: typeof ref === 'string' && /^[a-zA-Z0-9-]{6,80}$/.test(ref) ? ref : null };
}

/**
 * A short, safe summary of a provider error body: the message-like field only, any run of 6+ digits masked,
 * limited to 120 characters. Used for diagnosis; never contains identifiers.
 */
export function providerMessage(body: string): string {
  let msg = '';
  try {
    const o = JSON.parse(body) as Record<string, unknown>;
    const pick = (x: unknown): string => typeof x === 'string' ? x : '';
    msg = pick(o.message) || pick(o.Message) || pick(o.error) || pick(o.title) || pick(o.detail) || pick(o.responseMessage)
      || (o.errors && typeof o.errors === 'object' ? JSON.stringify(o.errors) : '');
  } catch { msg = body; }
  msg = msg.replace(/\d{6,}/g, '#').replace(/[^\w .,:;()'#/-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return msg ? `: ${msg}` : '';
}

/** Periculum JSON statement format (format=periculum). Amounts in major NGN units; type "Credit" or "Debit". */
export type PericulumJsonTransaction = { date: string; description: string; balance: number; amount: number; type: 'Credit' | 'Debit' };
export type PericulumJsonStatement = { statementName: string; transactions: PericulumJsonTransaction[] };

/** Periculum's documented date style in JSON statements: M/D/YYYY. */
export const periculumDate = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return `${m}/${d}/${y}`;
};

/**
 * A synthetic business statement for connection tests: six months of made-up sales receipts and expenses.
 * Contains no customer data. Deterministic for a given end month.
 */
export function syntheticPericulumStatement(endMonthIso: string): PericulumJsonStatement {
  const end = new Date(`${endMonthIso.slice(0, 7)}-01T00:00:00Z`);
  const tx: PericulumJsonTransaction[] = [];
  let balance = 2_500_000;
  const push = (iso: string, description: string, amount: number, type: 'Credit' | 'Debit') => {
    balance = Math.round((balance + (type === 'Credit' ? amount : -amount)) * 100) / 100;
    tx.push({ date: periculumDate(iso), description, balance, amount, type });
  };
  for (let i = 5; i >= 0; i--) {
    const m = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - i, 1));
    const ym = m.toISOString().slice(0, 7);
    const day = (d: number) => `${ym}-${String(d).padStart(2, '0')}`;
    push(day(2), 'TRF FROM SYNTHETIC CUSTOMER A SALES INVOICE', 3_200_000 + i * 50_000, 'Credit');
    push(day(5), 'POS SETTLEMENT SYNTHETIC STORE', 850_000 + i * 10_000, 'Credit');
    push(day(8), 'SUPPLIER PAYMENT SYNTHETIC RAW MATERIALS', 1_400_000, 'Debit');
    push(day(12), 'TRF FROM SYNTHETIC CUSTOMER B SALES INVOICE', 1_900_000, 'Credit');
    push(day(15), 'STAFF SALARIES SYNTHETIC PAYROLL', 1_100_000, 'Debit');
    push(day(20), 'DIESEL AND UTILITIES SYNTHETIC', 380_000, 'Debit');
    push(day(25), 'RENT SYNTHETIC WAREHOUSE', 450_000, 'Debit');
    push(day(27), 'BANK CHARGES', 2_500, 'Debit');
  }
  return { statementName: `Credit360 synthetic connection test ${endMonthIso.slice(0, 7)}`, transactions: tx };
}

/** Find the statement key in an analytics reply (object, nested data, or first array element). */
export function periculumStatementKey(raw: unknown): number | null {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const o = seedObject(first);
  const d = seedObject(o.data);
  for (const v of [o.key, o.Key, o.statementKey, o.StatementKey, d.key, d.Key, d.statementKey]) {
    const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
    if (typeof n === 'number' && Number.isInteger(n) && n > 0) return n;
  }
  return null;
}
export type PericulumCreditScore = {
  baseScore: number | null; rulesScore: number | null; calculatedScore: number; didPass: boolean | null;
  passCount: number; failCount: number; scorecardType: string | null; decisionEligible: false;
};
/** Generate Credit Score reply: {rulesScore, baseScore, calculatedScore, didPass, passReasons[], failReasons[], type}. */
export function parsePericulumCreditScore(raw: unknown): PericulumCreditScore {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const outer = seedObject(first);
  const o = seedObject(outer.data && !Array.isArray(outer.data) ? outer.data : outer);
  const pick = (...k: string[]) => { for (const x of k) if (o[x] !== undefined && o[x] !== null) return o[x]; return undefined; };
  const num = (v: unknown) => { const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : NaN; return Number.isFinite(n) ? n : null; };
  const calc = num(pick('calculatedScore', 'CalculatedScore'));
  if (calc === null || calc < 0 || calc > 100000) throw new IntegrationError('Periculum', 'Credit score response missing a valid calculated score', false);
  const pass = pick('passReasons', 'PassReasons'), fail = pick('failReasons', 'FailReasons'), didPass = pick('didPass', 'DidPass'), type = pick('type', 'Type');
  return {
    baseScore: num(pick('baseScore', 'BaseScore')), rulesScore: num(pick('rulesScore', 'RulesScore')), calculatedScore: calc,
    didPass: typeof didPass === 'boolean' ? didPass : null,
    passCount: Array.isArray(pass) ? pass.length : 0, failCount: Array.isArray(fail) ? fail.length : 0,
    scorecardType: typeof type === 'string' ? type.slice(0, 40) : null, decisionEligible: false,
  };
}

/** Periculum processingStatus, normalised: PROCESSING (wait), PROCESSED, or a terminal failure code. */
export function periculumProcessing(raw: unknown): { state: 'PROCESSING' | 'PROCESSED' | 'FAILED'; status: string } {
  const o = seedObject(Array.isArray(raw) ? raw[0] : raw);
  const status = String(o.processingStatus ?? o.ProcessingStatus ?? '').trim().toUpperCase().slice(0, 40);
  if (status === 'PROCESSED') return { state: 'PROCESSED', status };
  if (status === '' || status === 'UPLOADED' || status === 'PROCESSING') return { state: 'PROCESSING', status: status || 'UPLOADED' };
  return { state: 'FAILED', status };
}

/** A minimal single-font PDF (text only), enough for a synthetic statement upload. */
export function minimalPdf(lines: string[]): Buffer {
  const esc = (t: string) => t.replace(/[^\x20-\x7e]/g, ' ').replace(/([\\()])/g, '\\$1');
  const perPage = 50;
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += perPage) pages.push(lines.slice(i, i + perPage));
  const objs: string[] = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((pl, i) => {
    const content = `BT /F1 9 Tf 40 800 Td 12 TL ${pl.map((l) => `(${esc(l)}) Tj T*`).join(' ')} ET`;
    objs[pageIds[i]!] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i]! + 1} 0 R >>`;
    objs[pageIds[i]! + 1] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) { offsets[i] = Buffer.byteLength(out, 'latin1'); out += `${i} 0 obj\n${objs[i]}\nendobj\n`; }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** The synthetic statement as a PDF: header plus one line per made-up transaction. No customer data. */
export function syntheticPericulumStatementPdf(endMonthIso: string): { pdf: Buffer; transactionCount: number; fileName: string } {
  const s = syntheticPericulumStatement(endMonthIso);
  const money = (n: number) => n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const lines = [
    'SYNTHETIC TEST BANK - STATEMENT OF ACCOUNT (TEST DATA ONLY)',
    'Account name: CREDIT360 SYNTHETIC TEST BUSINESS LTD    Account number: 0000000000    Currency: NGN',
    `Period: ${s.transactions[0]!.date} to ${s.transactions[s.transactions.length - 1]!.date}`,
    '',
    'Date        Description                                         Debit          Credit         Balance',
    ...s.transactions.map((t) => `${t.date.padEnd(11)} ${t.description.padEnd(50).slice(0, 50)} ${(t.type === 'Debit' ? money(t.amount) : '').padStart(14)} ${(t.type === 'Credit' ? money(t.amount) : '').padStart(14)} ${money(t.balance).padStart(14)}`),
  ];
  return { pdf: minimalPdf(lines), transactionCount: s.transactions.length, fileName: `credit360-synthetic-${endMonthIso.slice(0, 7)}-${Date.now().toString(36)}.pdf` };
}

export type PericulumDiagnostic = {
  method: string; path: string; status: number | null; contentType?: string | null; requestId?: string | null;
  durationMs: number; classification: string; body?: string;
  clientId?: string; authHost?: string; whitespaceTrimmed?: { clientId: boolean; clientSecret: boolean };
  secretHints?: { sameAsWebhookSecret: boolean; looksLikeOAuthClientSecret: boolean };
};
const REQUEST_ID_HEADERS = ['x-request-id', 'x-correlation-id', 'request-id', 'x-amzn-requestid', 'x-amz-cf-id', 'cf-ray', 'traceparent'];
/** Error category from an HTTP status. */
export function classifyPericulum(status: number): string {
  if (status >= 200 && status < 300) return 'OK';
  if (status === 400) return 'BAD_REQUEST';
  if (status === 401) return 'UNAUTHORISED';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409 || status === 422) return 'REJECTED';
  if (status === 429) return 'RATE_LIMITED';
  return status >= 500 ? 'PROVIDER_ERROR' : 'HTTP_ERROR';
}
function diagnostic(method: string, path: string, res: Response, text: string, durationMs: number): PericulumDiagnostic {
  const header = (n: string) => res.headers?.get?.(n) ?? null;
  const requestId = REQUEST_ID_HEADERS.map(header).find((v) => v) ?? null;
  return {
    method, path, status: res.status, contentType: header('content-type'), requestId: requestId ? requestId.replace(/[^\w.:/-]/g, '').slice(0, 100) : null,
    durationMs, classification: classifyPericulum(res.status),
    // Only for failures, and sanitised: digit runs masked, 200 characters at most. Successful bodies (customer data) are never logged.
    ...(res.ok ? {} : { body: text.trim() ? (providerMessage(text).replace(/^: /, '') || '(unreadable)').slice(0, 200) : '(empty body)' }),
  };
}
/** One JSON line per Periculum call in the server log (Render). Test hook: set periculumLog.sink. */
export const periculumLog: { sink: (line: string) => void } = { sink: (line) => console.warn(line) };
function logPericulum(d: PericulumDiagnostic) {
  periculumLog.sink(JSON.stringify({ event: 'periculum_call', env: process.env.APP_ENV ?? 'unknown', ...d }));
}
