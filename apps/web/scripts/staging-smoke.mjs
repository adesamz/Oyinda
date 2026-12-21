// Credit360 staging smoke test: drives a real browser through the deployed web app (Vercel → Render API → Supabase)
// and checks the session cookie, CSRF, document upload and download, the background worker and staff sign-in.
//
//   cd apps/web
//   BASE=https://<your-vercel-app>.vercel.app DATABASE_URL='<Supabase session pooler URI>' \
//   DEMO_STAFF_PASSWORD='<from Render>' node scripts/staging-smoke.mjs
//
// STAGING ONLY (it refuses APP_ENV=production). It reads the mock SMS outbox for the sign-in code, back-dates open OTP
// challenges so a new code can be issued, uploads one small "Staging smoke test" document to a DEMO facility and
// queues one harmless term-sheet refresh job. Set SMOKE_COMPLETE_MFA=1 only for a throwaway staff account: it enrols
// that account's authenticator with a key nobody else holds (SMOKE_STAFF_USER, default demo.rm).
import { chromium } from '@playwright/test';
import pg from 'pg';

const BASE = process.env.BASE;
const STAFF = process.env.SMOKE_STAFF_USER ?? 'demo.rm';
if (!BASE || !process.env.DATABASE_URL || !process.env.DEMO_STAFF_PASSWORD) { console.error('Set BASE, DATABASE_URL and DEMO_STAFF_PASSWORD'); process.exit(2); }
const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ...(process.env.DATABASE_URL.includes('supabase') ? { ssl: { rejectUnauthorized: false } } : {}) });
await db.connect();
const results = [];
const { createHmac } = await import('node:crypto');
const totpNow = (key) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const ch of key.replace(/\s|=/g, '').toUpperCase()) bits += A.indexOf(ch).toString(2).padStart(5, '0');
  const k = Buffer.from(bits.match(/.{8}/g).map((y) => parseInt(y, 2))); const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac('sha1', k).update(msg).digest(); const o = h[h.length - 1] & 0xf;
  return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`); };

const { existsSync } = await import('node:fs');
const browser = await chromium.launch(existsSync('/opt/pw-browsers/chromium') ? { executablePath: '/opt/pw-browsers/chromium' } : {});
const meta = await (await fetch(`${BASE}/api/meta`)).json();
if (meta?.data?.environment === 'production') { console.error('Refusing to run against production'); process.exit(2); }
const ctx = await browser.newContext({ baseURL: BASE });
const page = await ctx.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

// 1. Public page loads with the security headers and no CSP violations
const r = await page.goto('/staff/login');
check('web app served (deep link /staff/login)', r.status() === 200);
check('CSP header present on HTML', /frame-ancestors 'none'/.test(r.headers()['content-security-policy'] ?? ''));
await page.waitForLoadState('networkidle');
check('DEMO / staging banner visible', await page.getByText(/demo|staging|non-production/i).first().isVisible().catch(() => false));

// 2. Customer sign-in: password + SMS OTP (mock messaging → mock_outbox)
await db.query(`UPDATE otp_challenge SET created_at = created_at - interval '1 hour'`);
await page.goto('/login');
await page.getByLabel('Company e-mail address').fill('treasury@abc-manufacturing.demo');
await page.getByLabel(/^Password/).fill('Gazelle#Portal2026');
const startResp = page.waitForResponse((r) => r.url().includes('/api/auth/customer/login/start'));
await page.getByRole('button', { name: 'Continue' }).click();
const start = (await (await startResp).json()).data ?? {};
const otpBox = page.locator('input[inputmode="numeric"]').first();
await otpBox.waitFor({ timeout: 15000 });
let code;
if (start.method === 'TOTP_ENROL' || start.method === 'TOTP') {
  // Demo customers on staging use an authenticator app. Enrolment returns the otpauth link; an enrolled customer is not testable here.
  const secret = start.enrolment?.uri ? new URL(start.enrolment.uri).searchParams.get('secret') : null;
  if (!secret) { console.error('Customer is already enrolled with an authenticator: use a fresh demo customer or reset its enrolment.'); process.exit(2); }
  code = totpNow(secret);
} else {
  for (let i = 0; i < 20 && !code; i++) {
    const o = await db.query(`SELECT body FROM mock_outbox WHERE destination=$1 ORDER BY id DESC LIMIT 1`, ['08030000001']);
    code = /code is (\d{6})/.exec(o.rows[0]?.body ?? '')?.[1];
    if (!code) await new Promise((res) => setTimeout(res, 500));
  }
}
await otpBox.fill(code);
await page.getByRole('button', { name: 'Sign in' }).click();
await page.waitForURL(/\/portal/, { timeout: 20000 });
check(`customer sign-in through the proxy (password + ${start.method === 'SMS' ? 'SMS code' : 'authenticator'})`, true);

const [cookie] = (await ctx.cookies()).filter((c) => c.name === 'gz_session');
check('session cookie is HttpOnly, SameSite=Strict, Secure on HTTPS, host-only on the web origin', !!cookie && cookie.httpOnly && cookie.sameSite === 'Strict' && cookie.domain === new URL(BASE).hostname && (new URL(BASE).protocol === 'http:' || cookie.secure), JSON.stringify({ httpOnly: cookie?.httpOnly, sameSite: cookie?.sameSite, domain: cookie?.domain, secure: cookie?.secure }));

// 3. Session persists across a reload
await page.reload();
await page.waitForLoadState('networkidle');
await page.waitForTimeout(1500);
check('still on the portal after reload', /\/portal/.test(page.url()), page.url());
const s = await page.evaluate(async () => (await (await fetch('/api/auth/session')).json()).data);
check('session persists after reload', !!s && !!s.csrfToken, s ? `subject=${s.subjectType ?? s.user?.type ?? 'ok'}` : 'no session');

// 4. CSRF: a state-changing call without the token is refused; with it, accepted
const noToken = await page.evaluate(async () => (await fetch('/api/auth/session/keep-alive', { method: 'POST' })).status);
check('POST without CSRF token refused', noToken === 403, `status ${noToken}`);
const withToken = await page.evaluate(async (t) => (await fetch('/api/auth/session/keep-alive', { method: 'POST', headers: { 'x-csrf-token': t } })).status, s.csrfToken);
check('POST with CSRF token accepted', withToken >= 200 && withToken < 300, `status ${withToken}`);

// 5. Upload a document through the proxy (multipart, encrypted storage), then download via single-use grant
const fac = await page.evaluate(async () => (await (await fetch('/api/facilities')).json()).data);
const list = Array.isArray(fac) ? fac : fac?.items ?? [];
const facilityId = (list.find((f) => ['DRAFT', 'IN_REVIEW', 'SUBMITTED', 'RETURNED'].includes(f.status)) ?? list[0])?.id;
const up = await page.evaluate(async ({ id, t }) => {
  const c = await fetch(`/api/facilities/${id}/documents`, { method: 'POST', headers: { 'x-csrf-token': t, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Staging smoke test' }) });
  const doc = await c.json();
  if (!c.ok) return { status: c.status, body: doc };
  const pdf = `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% staging smoke ${Math.random()}\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
  const f = new FormData(); f.append('file', new Blob([pdf], { type: 'application/pdf' }), 'smoke.pdf');
  const res = await fetch(`/api/documents/${doc.data.id}/upload`, { method: 'POST', body: f, headers: { 'x-csrf-token': t } });
  return { status: res.status, body: { data: { id: doc.data.id }, upload: await res.json().catch(() => ({})) } };
}, { id: facilityId, t: s.csrfToken });
check('document upload through the proxy', up.status >= 200 && up.status < 300, `status ${up.status} ${up.status >= 300 ? JSON.stringify(up.body).slice(0, 200) : ''}`);
const docId = up.body?.data?.id ?? up.body?.data?.document?.id;
if (docId) {
  const dl = await page.evaluate(async ({ id, t }) => {
    const g = await (await fetch(`/api/documents/${id}/grant`, { method: 'POST', headers: { 'x-csrf-token': t, 'content-type': 'application/json' }, body: JSON.stringify({ disposition: 'attachment' }) })).json();
    const a = await fetch(g.data.url); const b = await fetch(g.data.url);
    return { first: a.status, bytes: (await a.arrayBuffer()).byteLength, second: b.status };
  }, { id: docId, t: s.csrfToken });
  check('download via single-use grant decrypts the file', dl.first === 200 && dl.bytes > 50, `bytes ${dl.bytes}`);
  check('grant cannot be reused', dl.second >= 400, `status ${dl.second}`);
}

// 6. Background worker (separate process): enqueue a real job and wait for it to finish
const fid = (await db.query(`SELECT id FROM facility_request LIMIT 1`)).rows[0].id;
const job = (await db.query(`INSERT INTO job(queue, payload, max_attempts) VALUES ('termsheet.refresh', $1, 3) RETURNING id`, [JSON.stringify({ reason: 'staging smoke', facilityId: fid })])).rows[0].id;
let st;
for (let i = 0; i < 30; i++) { st = (await db.query(`SELECT status, last_error FROM job WHERE id=$1`, [job])).rows[0]; if (st.status === 'DONE' || st.status === 'DEAD') break; await new Promise((res) => setTimeout(res, 1000)); }
check('worker picked up and completed a queued job', st.status === 'DONE', `status ${st.status}${st.last_error ? ' ' + st.last_error.slice(0, 120) : ''}`);

// 7. Sign out clears the session
const out = await page.evaluate(async (t) => (await fetch('/api/auth/logout', { method: 'POST', headers: { 'x-csrf-token': t } })).status, s.csrfToken);
const after = await page.evaluate(async () => (await (await fetch('/api/auth/session')).json()).data);
check('sign-out ends the session', !after, `logout status ${out}`);

// 8. Staff local sign-in reaches the MFA step (password from DEMO_STAFF_PASSWORD)
await page.goto('/staff/login');
await page.getByLabel('Username').fill(STAFF);
await page.getByLabel('Credit360 password').fill(process.env.DEMO_STAFF_PASSWORD);
await page.getByRole('button', { name: 'Continue' }).click();
const qrShown = await page.getByRole('img', { name: /QR code/i }).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
await page.getByText(/Can.t scan\? Enter a setup key/).click().catch(() => {});
const key = qrShown ? await page.getByLabel('Setup key').innerText({ timeout: 5000 }).catch(() => '') : '';
check('staff local sign-in accepted, MFA enrolment QR and setup key shown', qrShown && !!key);
if (key && process.env.SMOKE_COMPLETE_MFA === '1') {
  const code = totpNow(key);
  await page.locator('input').last().fill(code);
  await page.getByRole('button', { name: /verify|sign in|continue|confirm/i }).last().click();
  const ok = await page.waitForURL(/\/work/, { timeout: 20000 }).then(() => true).catch(() => false);
  check('staff MFA enrolment completed, staff workspace opens', ok, page.url());
}

const unexpected = consoleErrors.filter((m) => !/status of (403|400|404)/.test(m)); // the deliberate CSRF, probe and grant-reuse checks above
check('no unexpected browser console errors (CSP etc.)', unexpected.length === 0, unexpected.slice(0, 3).join(' | '));
await browser.close();
await db.end();
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
