# Credit360 staging: Vercel + Render + Supabase

A hosted **STAGING / NON-PRODUCTION** deployment (`APP_ENV=staging`, every integration mocked). The single-container
layout in [`deploy-supabase.md`](deploy-supabase.md) still works; this guide splits the web app onto Vercel.

```
Browser ──HTTPS──▶ Vercel  (static web app; /api/* and /health/* rewritten, same origin for the browser)
                     │
                     └──HTTPS──▶ Render web service  credit360-staging-api     (PROCESS_TYPE=web: migrations, seeding, API)
                                 Render worker        credit360-staging-worker  (PROCESS_TYPE=worker: jobs and sweeps)
                                        │
                                        ├──TLS, certificate verified──▶ Supabase Postgres (session pooler, port 5432)
                                        └──HTTPS, service-role key────▶ Supabase Storage  (private bucket, objects pre-encrypted)
```

## 1. Why this layout

| Part | Host | Reason |
|---|---|---|
| Web app (React + Vite) | **Vercel** | Static build on a CDN. `vercel.json` rewrites `/api/*` and `/health/*` to Render, so the browser only ever talks to the Vercel origin |
| API (Fastify) | **Render web service** (Docker) | Long-running Node server with in-process rate limiting, multipart uploads up to 20 MB and a Postgres pool. Not rewritten for serverless: that would mean replacing the per-instance rate limiter, the start-up migration and seeding, and the upload path, with no gain for staging |
| Background worker | **Render background worker** (same image) | A permanent loop: `SKIP LOCKED` job queue plus advisory-locked sweeps (SLA every minute, monitoring and document expiry every 6 hours). Needs a process that never sleeps |
| Database | **Supabase Postgres** | Session pooler (IPv4, supports the session-level advisory locks the worker takes). The transaction pooler (6543) would break those locks |
| Documents | **Supabase Storage** | Private bucket. Files are AES-256-GCM encrypted by the API before upload, so Storage only ever holds ciphertext |

**Why the rewrite instead of CORS.** The app is built same-origin: the session cookie is `SameSite=Strict`, the CSRF
check requires `Origin` to equal `WEB_ORIGIN`, the browser client calls relative `/api/...` URLs, and `@fastify/cors`
is installed but deliberately not registered. Calling Render directly from a Vercel page would need CORS, a
`SameSite=None` third-party cookie (blocked by Safari and increasingly by Chrome) and code changes in auth. With the
rewrite none of that changes, and Vercel overwrites `X-Forwarded-For` with the visitor's address, so the per-IP sign-in
limits still apply to each visitor.

**Single region.** Put Supabase in `eu-central-1` (Frankfurt) and both Render services in `frankfurt`
(`render.yaml` sets this). Every API call crosses Vercel → Render → Supabase, so keep the last two together.

## 2. What the repository audit found

Audited on branch `virtual-disbursement-ledger` (commit `b5a6b4e`). That branch contains everything in
`approvals-designated-only` plus the virtual ledger. **The default branch (`claude/gazelle-platform-build-1iq76a`) has no
`render.yaml`, `Dockerfile`, `deploy/supabase-setup.sql` or migration 0016: it cannot be deployed this way.**

| Item | State |
|---|---|
| Package manager | pnpm 10.28.0 workspaces (`apps/api`, `apps/web`, `packages/shared`), Node ≥ 22. Present |
| `Dockerfile` | Builds API + web in one image; runs `scripts/start.sh` with `tsx`. Present, unchanged |
| `scripts/start.sh` | `PROCESS_TYPE=all|web|worker`; runs migrations + seeding (`src/seed/init.ts`) before the API. Present, unchanged |
| API entry `src/server.ts` | Migrates, then listens. Present, unchanged |
| Worker entry `src/worker.ts` | Job loop + 4 advisory-locked sweeps; safe with several replicas. Present, unchanged |
| Migrations | 18 files (0001–0016, 0020, 0021), checksum-tracked in `schema_migration`; re-running skips applied files and refuses edited ones. Verified twice against PostgreSQL 16 |
| `deploy/supabase-setup.sql` | Generated from the migrations; all 18 checksums match; refuses to run on a non-empty database. Verified on a simulated Supabase project (roles + `extensions` schema) |
| Data API lockdown | RLS on every table with no policies, all grants revoked from `anon`, `authenticated`, `service_role`, re-applied after every migration. Verified: 93/93 tables, 0 grants |
| Storage | `local` or `supabase` backend; private bucket created on first use; refuses a public bucket. Present, unit-tested |
| Auth | Customer: password + SMS OTP (mock). Staff: `local` password + TOTP, or mock directory. Cookie `gz_session`: HttpOnly, SameSite=Strict, Secure (image sets `COOKIE_SECURE=true`), host-only. Present |
| CSRF / CORS | `Origin` must equal `WEB_ORIGIN` plus a synchroniser token. No CORS by design. Present |
| Frontend API config | Relative URLs, `credentials: 'same-origin'`; only optional build variable `VITE_ACCOUNT_OPENING_URL`. Present |
| `render.yaml` | Single service (`PROCESS_TYPE=all`). **Modified** on `deploy/vercel-staging`: separate API and worker |
| `vercel.json` | Missing. **Created** (`apps/web/vercel.json`) |
| Live integrations | All `live` adapters are unprovisioned stubs; mock mode is the only working mode |

### Changes made on branch `deploy/vercel-staging`

| File | Change | Why |
|---|---|---|
| `apps/web/vercel.json` | **New.** Rewrites, SPA fallback, the same security headers the API sends (CSP, HSTS, frame-ancestors none …), immutable caching for hashed assets, `no-store` for HTML, rewrite caching off for `/api` and `/health` | Vercel hosting |
| `render.yaml` | API (`PROCESS_TYPE=web`, `SERVE_WEB_APP=false`) and worker as two services in Frankfurt; worker reads every shared secret from the API service (`fromService`) | Separate worker; one place to enter secrets, so the keys cannot drift |
| `apps/api/src/http/app.ts` | `SERVE_WEB_APP=false` stops the API serving the web app | Otherwise `*.onrender.com` serves a second copy of the app on an origin whose sign-ins the CSRF check rejects |
| `apps/web/vite.config.ts` | Fonts are never inlined as `data:` URLs | **Existing bug:** the CSP (`font-src 'self'`) blocked the inlined Plus Jakarta Sans subsets in every hosted build, single container included |
| `apps/api/.env.example` | Documents `HOST`, `TRUST_PROXY`, `PROCESS_TYPE`, `SEED_DEMO_DATA`, `WEB_DIST_DIR`, `SERVE_WEB_APP` | They were used but undocumented |
| `apps/api/test/deployment.test.ts` | 3 tests: web served by default, API-only with the flag, foreign `Origin` refused | Regression cover |
| `apps/web/scripts/staging-smoke.mjs` | **New.** Browser smoke test for a deployed staging site | Section 8 |
| `docs/api-reference.md` | Regenerated (route line numbers moved) | The access test checks it is current |

Local verification of this branch: typecheck, lint, 240/240 API tests, web build; the full topology (API with
`SERVE_WEB_APP=false`, worker as its own process, a stand-in for Vercel's rewrite) passed the 17-check smoke test in
Chromium. **Nothing has been deployed to Vercel, Render or Supabase yet.**

## 3. Environment variables

Public = may appear in the browser bundle. Everything else is secret and lives only where listed. **Vercel holds no
secrets.**

| Variable | Service | Required | Where to set | Public / secret | Purpose |
|---|---|---|---|---|---|
| `APP_ENV` = `staging` | API, worker | Yes | `render.yaml` | Public | Non-production: DEMO banner, mocks allowed, DEMO data allowed |
| `PROCESS_TYPE` = `web` / `worker` | API / worker | Yes | `render.yaml` | Public | What `start.sh` runs |
| `SERVE_WEB_APP` = `false` | API | Yes (this layout) | `render.yaml` | Public | API only on the Render address |
| `SEED_DEMO_DATA` = `true` | API | Staging | `render.yaml` | Public | Baseline config + DEMO data on start-up, resumable |
| `WEB_ORIGIN` | API (worker via `fromService`) | Yes | Render dashboard, API service | Public value | Exact Vercel origin, e.g. `https://credit360-staging.vercel.app`, no trailing slash. CSRF origin and links in e-mails |
| `DATABASE_URL` | API, worker | Yes | Render (API service) | **Secret** | Supabase **session pooler** URI, port 5432 |
| `DATABASE_SSL_CA` | API, worker | Yes | Render (API service) | Secret (not sensitive, but keep with the URL) | Supabase server CA (PEM); enables verified TLS |
| `DATABASE_POOL_MAX` = `5` | API, worker | Recommended | `render.yaml` | Public | 5 + 5 within the pooler's ~15 on the smallest plan |
| `STORAGE_BACKEND` = `supabase` | API, worker | Yes | `render.yaml` | Public | Documents in Supabase Storage |
| `SUPABASE_URL` | API, worker | Yes | Render (API service) | Public value | `https://<ref>.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | API, worker | Yes | Render (API service) | **Secret** | Storage only, server side. Never in Vercel or the browser |
| `SUPABASE_STORAGE_BUCKET` | API, worker | No (`credit360-documents`) | — | Public | Bucket name |
| `HMAC_KEY` | API, worker | Yes | Render (API service) | **Secret** | 32 random bytes, base64. OTP, lookup hashes, CSRF |
| `DATA_KEY` | API, worker | Yes | Render (API service) | **Secret** | 32 random bytes, base64. Field and document encryption. **Losing it makes encrypted data unreadable** |
| `DATA_KEY_ID` | API, worker | No (`local-v1`) | — | Public | Key label stored with ciphertext |
| `CBA_MODE`, `IDENTITY_MODE`, `MESSAGING_MODE`, `AD_MODE`, `BUREAU_MODE`, `RARORAC_MODE`, `AV_MODE` = `mock` | API, worker | Yes (staging) | `render.yaml` | Public | Mock core banking (incl. disbursement), identity, SMS/e-mail (to `mock_outbox`), directory, bureau, RAROC, antivirus |
| `AI_MODE` = `local` | API, worker | No | `render.yaml` | Public | Built-in drafting, no external AI calls |
| `STAFF_AUTH_MODE` = `local` | API, worker | Yes | `render.yaml` | Public | Staff password + authenticator |
| `DEMO_STAFF_PASSWORD` | API | Staging | Render (API service) | **Secret** | Temporary password for DEMO staff without one. 14+ chars, upper, lower, digit, symbol. Refused in production |
| `BOOTSTRAP_ADMIN_USERNAME` = `demo.superadmin` | API | Staging | `render.yaml` | Public | Gets a single-use activation link at start-up |
| `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_NAME` | API | Only if no admin can sign in | Render | Public | Creates that admin |
| `MOCK_AD_DEMO_PASSWORD` | API | Only for `STAFF_AUTH_MODE=directory` | Render (API service) | **Secret** | Mock directory password, 12+ chars |
| `HOST`, `PORT`, `TRUST_PROXY`, `COOKIE_SECURE`, `NODE_ENV`, `WEB_DIST_DIR` | API, worker | Set by the image | `Dockerfile` | Public | `0.0.0.0`, `4000`, `true`, `true`, `production`, built web path |
| `SESSION_IDLE_MINUTES` (15), `SESSION_ABSOLUTE_HOURS` (8), `SINGLE_SESSION` (true), `AUTH_RATE_LIMIT_PER_15MIN` (10), `MAX_UPLOAD_MB` (20), `LOG_LEVEL` (info) | API | No | Render if needed | Public | Defaults shown |
| `VITE_ACCOUNT_OPENING_URL` | Vercel (build) | No | Vercel project → Environment Variables | **Public** (in the bundle) | "Open an account" link on the welcome page |
| `ENABLE_EXPERIMENTAL_COREPACK` = `1` | Vercel (build) | Recommended | Vercel project → Environment Variables | Public | Use exactly `pnpm@10.28.0` from `package.json` |

GitHub Actions secrets (only if you use the **Supabase database setup** workflow): `DATABASE_URL`, `DATABASE_SSL_CA`,
`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `HMAC_KEY`, `DATA_KEY`, `MOCK_AD_DEMO_PASSWORD`, with the **same** values
as Render.

Make new keys for staging (`openssl rand -base64 32`, twice). Never reuse production keys or credentials. Keep
`DATA_KEY`, `HMAC_KEY`, the database password and `DEMO_STAFF_PASSWORD` in a password manager.

## 4. Deployment steps

Legend: 🧑 manual action in a dashboard · ✅ expected result.

### 4.1 Repository preparation
1. 🧑 Push branch `deploy/vercel-staging` to GitHub (it is based on `virtual-disbursement-ledger`).
2. ✅ GitHub Actions **CI** passes on the branch (typecheck, lint, API tests, build, audit, browser suites).
3. Decide the two addresses before creating anything (they reference each other):
   - Vercel project name `credit360-staging` → `https://credit360-staging.vercel.app`
   - Render service name `credit360-staging-api` → `https://credit360-staging-api.onrender.com`

   If either platform adds a suffix because the name is taken, use the address it actually gives you in 4.3 and 4.5.

### 4.2 Supabase project and database
1. 🧑 Supabase → **New project**, region **Central EU (Frankfurt)**, strong database password (password manager).
2. 🧑 **Connect → Session pooler** → copy the URI (`…pooler.supabase.com:5432/postgres`), put the password in.
3. 🧑 **Project Settings → Database → SSL Configuration → Download certificate**; turn on **Enforce SSL**.
4. 🧑 **Project Settings → API Keys**: copy the Project URL and the `service_role` (or secret) key.
5. Schema: nothing to do. The API runs every migration on start-up (4.3). Optional, to see the tables first: SQL
   Editor → paste `deploy/supabase-setup.sql` → Run.
6. 🧑 Optional hardening: **Project Settings → Data API** → disable it. Credit360 never uses it.
7. ✅ Later, after 4.3: Table Editor lists the tables; **Advisors** shows "RLS enabled, no policy" as information only
   (intended); **Storage** shows the private `credit360-documents` bucket after the first upload.

Do not enable Supabase's GitHub/migrations integration; the app owns the schema.

### 4.3 API (Render web service)
1. 🧑 Render → **New → Blueprint** → this repository → branch `deploy/vercel-staging`.
2. 🧑 Enter the `sync: false` values for **credit360-staging-api** (table in section 3). `WEB_ORIGIN` =
   `https://credit360-staging.vercel.app`.
3. 🧑 **Apply**. Render builds the image once per service.
4. ✅ API logs: `applied 0001_core.sql` … `[init] baseline configuration seeded` … `[init] DEMO data complete` …
   `[init] complete`, then Fastify listening. Service shows **Live**.
5. ✅ `curl https://credit360-staging-api.onrender.com/health/ready` → `{"status":"ready"}`;
   `curl https://credit360-staging-api.onrender.com/` → `404` JSON (no web app on this address, intended).

### 4.4 Background worker (Render)
**Current `render.yaml` (free plan):** the worker runs inside the API container (`PROCESS_TYPE=all`), so there is no
separate worker service; it pauses while the free service sleeps. The paid two-service layout is kept, commented out,
at the end of `render.yaml`.

Created by the same Blueprint. ✅ Logs are quiet when healthy (it logs only errors). ✅ In Supabase SQL Editor:
`SELECT queue, status, count(*) FROM job GROUP BY 1,2;` shows the seeding jobs as `DONE` within a minute of the worker
starting.

### 4.5 Vercel frontend
1. Create the project (or 🧑 Vercel → **Add New → Project** → import the repository):
   - Project name `credit360-staging`; **Root Directory** `apps/web`; Framework **Vite** (from `vercel.json`).
   - **Production Branch**: `deploy/vercel-staging` (Settings → Git). On this project "Production" means the staging site.
   - Environment variables: `ENABLE_EXPERIMENTAL_COREPACK=1`; optionally `VITE_ACCOUNT_OPENING_URL`.
2. If the Render address differs from `https://credit360-staging-api.onrender.com`, edit both rewrite destinations in
   `apps/web/vercel.json`, commit, push.
3. ✅ Build log: `pnpm install --frozen-lockfile` then `vite build` → `dist`. Deployment **Ready**.

### 4.6 Environment variables
Confirm against section 3. Then confirm `WEB_ORIGIN` on Render equals the Vercel production address **exactly**
(scheme, no trailing slash). Changing it on Render redeploys the API; trigger a redeploy of the worker too.

### 4.7 Frontend-to-API connection
✅ `https://credit360-staging.vercel.app/health/ready` → `{"status":"ready"}` (through the rewrite).
✅ `https://credit360-staging.vercel.app/api/meta` → `environment: "staging"`, every integration `mock`.
✅ Deep link `https://credit360-staging.vercel.app/work/tasks` loads the app (SPA fallback), not a Vercel 404.

### 4.8 Authentication and sessions
1. Admin: Supabase Table Editor → `mock_outbox` → newest row for `demo.superadmin@altbank.demo` → open the link from
   `body` (it points at the Vercel address) → choose a password → enrol an authenticator.
2. DEMO staff (`demo.rm`, `demo.analyst` …): password = Render `DEMO_STAFF_PASSWORD`; first sign-in enrols MFA.
3. Customer: `treasury@abc-manufacturing.demo` / the DEMO customer password from the README; SMS code from
   `mock_outbox` (destination `08030000001`).
4. ✅ Browser dev tools → Application → Cookies: `gz_session` on `credit360-staging.vercel.app`, HttpOnly, Secure,
   SameSite=Strict. Reload keeps you signed in; 15 minutes idle shows the timeout warning; sign-out clears it.

### 4.9 Storage and database
✅ Upload a PDF on a facility, open it again (download works). Supabase Storage → `credit360-documents` holds an
object under `xx/yy/<48 hex>` that cannot be opened there (ciphertext, intended).
✅ Run the read-only check from a trusted machine with the Render values: `pnpm --filter @gazelle/api -s db:check` →
`All checks passed.` (tables all with RLS, 0 Data API grants, private bucket).

### 4.10 End-to-end staging tests
Run the smoke test (section 8), then the manual journey in section 7.

## 5. Common errors

| Symptom | Cause | Fix |
|---|---|---|
| API exits: `APP_ENV, WEB_ORIGIN must be set explicitly` | Variable missing on that service | Set on the API service; redeploy API and worker |
| API exits: `Invalid configuration: HMAC_KEY …` | Key shorter than 40 chars | `openssl rand -base64 32` (44 chars) |
| `self-signed certificate in certificate chain` / `DATABASE_SSL_CA is not a PEM certificate` | Wrong or truncated CA | Paste the whole downloaded `.crt`, `BEGIN` to `END` |
| `ENETUNREACH` / IPv6 address in the error | Direct connection string used | Use the **session pooler** URI |
| Worker logs `sweep failed` with lock errors, or jobs stuck `RUNNING` | Transaction pooler (6543) | Session pooler, port 5432 |
| `remaining connection slots are reserved` / `Max client connections reached` | Too many connections | `DATABASE_POOL_MAX=5` on both services, or a larger Supabase compute |
| Every sign-in: 403 "Request origin is not permitted" | `WEB_ORIGIN` ≠ the address in the browser (preview URL, custom domain, trailing slash) | Use the production Vercel address; set `WEB_ORIGIN` exactly |
| Sign-in works, next page signs you out | Cookie set on another host (opened the Render URL) | Use only the Vercel address |
| Vercel deep links 404 | `vercel.json` not picked up | Root Directory must be `apps/web` |
| Vercel build: `ERR_PNPM_LOCKFILE…` / wrong pnpm | Vercel's default pnpm | `ENABLE_EXPERIMENTAL_COREPACK=1` |
| `/api/*` returns Vercel 404 or 502 | Rewrite points at the wrong Render address, or the API is down | Fix the destination; check `/health/ready` on Render |
| Upload fails with 413 | File > 20 MB, or a platform limit on the proxy | `MAX_UPLOAD_MB`; see blocker B4 |
| `Supabase Storage … HTTP 401/403` | Wrong key (anon instead of service_role) | Use the service_role / secret key |
| `[init] INCOMPLETE: …` | An optional seeding step failed | Read the reason; the next start resumes |
| Document opens fail after changing keys | `DATA_KEY` changed | Restore the original `DATA_KEY`. Data written with the old key cannot be read with a new one |

## 6. Security checklist

- [ ] **CORS**: none needed and none enabled. `curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Origin: https://evil.example' -H 'content-type: application/json' -d '{}' https://credit360-staging.vercel.app/api/auth/staff/login` → `403`.
- [ ] **Cookies**: `gz_session` HttpOnly, Secure, SameSite=Strict, host-only on the Vercel domain.
- [ ] **CSRF**: a POST without `x-csrf-token` while signed in → 403 (smoke test covers it).
- [ ] **Sessions**: reload keeps the session; idle timeout 15 min; absolute 8 h; single session per user; sign-out revokes.
- [ ] **Rate limits**: 11 rapid failed sign-ins from one IP → 429; from another network still allowed.
- [ ] **Database permissions**: `db:check` → RLS on every table, 0 grants to `anon` / `authenticated` / `service_role`.
- [ ] **Storage**: bucket private; objects are ciphertext; downloads only through 60-second single-use grants.
- [ ] **Secrets**: none in Vercel; none in git (`git grep -nE "service_role|sb_secret|BEGIN CERTIFICATE"` finds only docs and test fixtures); Render secrets entered as `sync: false`.
- [ ] **Health**: Render health check `/health/ready` (checks the database).
- [ ] **Worker**: `job` table drains; no `DEAD` rows; SLA timers move.
- [ ] **Mocks**: `/api/meta` shows every integration `mock`; DEMO banner visible; no real SMS, e-mail or payments leave the system (`mock_outbox`, mock core banking, virtual ledger).
- [ ] **Headers**: HTML responses carry the CSP, HSTS, `frame-ancestors 'none'`; the browser console shows no CSP violations.
- [ ] **Vercel previews**: protected (Settings → Deployment Protection → Vercel Authentication). Previews cannot sign in anyway (different origin), by design.

## 7. End-to-end staging test plan

| # | Journey | Expected |
|---|---|---|
| 1 | `scripts/staging-smoke.mjs` (section 8) | All checks pass |
| 2 | Admin activation link → set password → enrol MFA → Control Centre | Admin console; audit shows the activation |
| 3 | Admin → Control Centre → Health | Database ready; integrations mock; worker activity recent |
| 4 | Customer onboarding (Welcome → Open portal) with a DEMO account number | OTP via `mock_outbox`; portal created |
| 5 | Customer: new facility request, upload documents, submit | Request `SUBMITTED`; RM task appears |
| 6 | Upload a ~15 MB PDF | Succeeds (checks blocker B4) |
| 7 | RM → analyst → approver flow (DEMO staff) | Tasks move; SLA timers advance (worker) |
| 8 | Offer issued → customer accepts → fulfilment → mock disbursement | Mock core banking confirms; virtual ledger shows balanced double entries |
| 9 | Generate credit memo (DOCX) and export a report | Files download |
| 10 | Idle 15 minutes | Warning, then signed out |

## 8. Smoke test

From a trusted machine (it needs the database URL to read the mock SMS outbox):

```bash
pnpm install --frozen-lockfile && pnpm --filter @gazelle/web exec playwright install chromium
cd apps/web
BASE=https://credit360-staging.vercel.app \
DATABASE_URL='<session pooler URI>' \
DEMO_STAFF_PASSWORD='<from Render>' \
node scripts/staging-smoke.mjs
```

It refuses production; uploads one "Staging smoke test" document; queues one term-sheet refresh job; stops staff
sign-in at the MFA step unless `SMOKE_COMPLETE_MFA=1` (only for a throwaway staff account). Running it more than about
10 times in 15 minutes from one IP trips the sign-in rate limit (by design).

## 9. Known blockers and recommendations

| # | Issue | Severity | Recommendation |
|---|---|---|---|
| B1 | Deployable files exist only on `virtual-disbursement-ledger` / `approvals-designated-only`, not on the default branch | Blocker | Deploy `deploy/vercel-staging`; merge to the default branch once staging is accepted |
| B2 | The ledger branch says migrations 0017–0019 (SeedFi, customer TOTP) exist elsewhere; they are not on GitHub | Risk | When they land, regenerate `deploy/supabase-setup.sql` (`pnpm --filter @gazelle/api supabase:sql`). The migrator applies new files whatever their number |
| B3 | Render's own address (`*.onrender.com`) is publicly reachable; a direct caller can set `X-Forwarded-For` and spread sign-in attempts over fake IPs | Medium | Per-account lockout still applies. Hardening: a shared secret header added by Vercel (`routes` transform) and required by the API |
| B4 | Vercel does not document a body-size limit for external rewrites; uploads go up to 20 MB | Verify | Test step 7.6. If large uploads fail, lower `MAX_UPLOAD_MB` or use a custom domain on Render for uploads |
| B5 | Vercel preview deployments have their own origins, so sign-in on them fails the CSRF check | Expected | Use the production alias; protect previews |
| B6 | Supabase free plan pauses after 7 days idle; Render free plan sleeps | Ops | Paid starter plans (`render.yaml` uses `starter`); resume Supabase from its dashboard |
| B7 | `apps/api/storage-test/` (≈1,800 encrypted test blobs, 18 MB) is committed although `.gitignore` excludes `storage-*/` | Hygiene | `git rm -r --cached apps/api/storage-test` (not shipped: `.dockerignore` excludes it) |
| B8 | `docs/deploy-supabase.md` says 89 tables; the ledger branch has 93 | Doc | Update the numbers |
| B9 | The runtime uses `tsx` (a dev dependency) inside the image | Accepted | Works because the image keeps dev dependencies. A compiled `dist` build would shrink the image later |

## 10. Rollback

| Component | Roll back by | Data effect |
|---|---|---|
| Vercel | Deployments → previous Ready deployment → **Promote** (instant) | None |
| API | Render → API service → Events → previous deploy → **Rollback** | None, unless the bad deploy added a migration (below) |
| Worker | Same, on the worker service. Roll back API and worker together | Jobs resume; `reclaimStale` re-queues stuck jobs after 15 min |
| Database schema | Migrations are forward-only. Restore: Supabase → Database → Backups (daily on paid plans; PITR add-on), or write a new corrective migration | Restoring loses data written after the backup |
| Configuration | Render → Environment → restore the previous value → redeploy both services. **Never change `DATA_KEY`/`HMAC_KEY` on a database that has data** | Changing keys makes existing encrypted data unreadable |
| Whole staging | Suspend both Render services and pause the Supabase project (nothing deleted); the Vercel project can stay | Resumable |
| Back to one container | Blueprint from `virtual-disbursement-ledger` (`PROCESS_TYPE=all`), `WEB_ORIGIN` = the Render address | Same database and keys work unchanged |

Before every risky change: export the Render environment (Environment → copy) to the password manager and take a
Supabase backup.

## 11. SeedFi and Periculum on staging

Merged from `pmtoje/Oyinda` branch `demo/credit360-seedfi-periculum` (adds migrations 0017 customer authenticator,
0018 SeedFi scores, 0019 Periculum analytics). Background and contract notes: `docs/seedfi-periculum-staging-integration.md`,
`docs/seedfi-credit360-completion-handoff.md`.

**What it does today**

| Provider | Built | Not built yet |
|---|---|---|
| SeedFi | Seed Score: customer consent (versioned, revocable), staff score request, score history kept apart from bureau checks, synthetic-identity test path | Loan disbursement, repayment tracking, co-lending (needs SeedFi's loan-engine API spec) |
| Periculum | Business statement analytics (OAuth client credentials): customer disclosure consent, staff "analyse validated statements", results as advisory metrics | Credit score / bureau, affordability decision |

Provider results are **advisory only**: never a decision basis, never auto-approval.

**Switches** (Render → `credit360-staging-api` → Environment; unset = off; never put them in `render.yaml`):

| Variable | Effect |
|---|---|
| `SEEDFI_API_KEY` | SeedFi staging key (secret) |
| `SEEDFI_STAGING_APPROVED=true` | Enables the SeedFi client. Host is fixed to `https://stg-loan-engine.theseedfi.com` |
| `SEEDFI_TEST_APPLICANT_JSON`, `SEEDFI_TEST_BVNS` | SeedFi-issued synthetic identities for the connectivity test (never real BVNs) |
| `SEEDFI_REAL_STAGING_APPROVED=true` | Allows scoring real applicants. **Only with written bank approval** |
| `PERICULUM_CLIENT_ID`, `PERICULUM_CLIENT_SECRET` | Periculum Insights OAuth credentials (secret) |
| `PERICULUM_AUTH_URL`, `PERICULUM_BASE_URL` | Provider-confirmed HTTPS staging token URL and API base |
| `PERICULUM_STAGING_APPROVED=true` | Enables the Periculum client |
| `PERICULUM_REAL_STAGING_APPROVED=true` | Allows sending validated statement transactions. **Only with written bank approval** and customer consent |

**Isolation guard** (`render.yaml`): `DEMO_ISOLATION_REQUIRED=true`, `DEMO_DATABASE_PROVIDER=supabase`,
`DEMO_DATABASE_PROJECT_REF=qaavvxuzlplhdqkxsiib`. The API refuses to start against any other database, including the
bank's production project.

**Sign-in change:** on staging, demo customers sign in with an authenticator app (QR on first sign-in) instead of an SMS
code; real customers keep SMS.

### 11.x SeedFi statement analysis and affordability (staging test)

Built from the SeedFi Loan Engine API documentation v2.0 (April 2026), sections 4.1, 4.2 and 4.4.

- **Flow:** `GET /analysis/api/v1/bank-statements/fetch`, then `POST /analysis/api/v1/bank-statements/analyze`
  (query parameters), then `POST /analysis/api/v1/statement-analysis/affordability/check` (JSON, `save:false`).
  Authenticated with `X-API-Key`. Only the staging origin `https://stg-loan-engine.theseedfi.com` is accepted.
- **Data sent:** only SeedFi's own published test customers (A: 6 months of history; B: 4 months). No Credit360
  applicant data is sent. Customer B stops after analysis (insufficient history), as SeedFi documents a 400 from affordability.
- **Route:** `POST /api/facilities/:id/seedfi-affordability-synthetic-check` (staff, `financials.validate`) and
  `GET /api/facilities/:id/seedfi-affordability-checks`. Results go to `seedfi_affordability_check`
  (migration 0022): synthetic only, immutable, no Data API access, advisory (`decisionEligible:false`).
- **Switches:** `APP_ENV=staging`, `SEEDFI_STAGING_APPROVED=true`, `SEEDFI_API_KEY`. The panel appears on the
  credit tab only when all three are set.
- **Seed Score test fix:** SeedFi's published score personas (BVNs 12345654321, 09876567890, 12345678901,
  98765432109) return fixed responses without an `is_dummy_data` flag; they are now accepted as synthetic.
- **Real customers (migration 0023):** SeedFi's `sterling` provider reads Alternative Bank account numbers (confirmed by
  the bank). Staff route `POST /api/facilities/:id/seedfi-affordability-checks` sends the customer's primary NGN account
  number from `customer_account`, the last six complete months, and pseudonymous IDs (`credit360-<uuid>`); no name or BVN.
  Requires `SEEDFI_REAL_STAGING_APPROVED=true` (bank approval) and the business's `SEEDFI_STATEMENT_V1` consent
  (portal: `POST /api/facilities/:id/seedfi-statement-consent`, revocable). One result per application per 24 hours;
  only the account's last four digits are stored.
- **Not in the SeedFi document:** disbursement, repayment tracking and co-lending.

### 11.y Real BVN checks on staging (Periculum), demo BVNs unchanged

- Identity checks are **sandbox-first**: the Credit360 sandbox identities (demo BVNs such as 22287654321) always use
  the sandbox. Any other BVN is checked with Periculum `POST /verify/bvn/prevalidate` (BVN-First Flow, step 1), only when
  `APP_ENV=staging`, `PERICULUM_STAGING_APPROVED=true`, `PERICULUM_REAL_STAGING_APPROVED=true` and the Periculum
  OAuth settings are present. Otherwise behaviour is unchanged (not found).
- Only first, middle and last name and date of birth are kept from Periculum's record; photo, phone, address, NIN
  and other attributes are discarded. The check is recorded as `provider_mode='LIVE'`, provider
  "Periculum BVN validation (staging)". NIN checks still use the sandbox.
- A VERIFIED BVN is what the real-applicant SeedFi Seed Score route requires (with `SEEDFI_REAL_STAGING_APPROVED=true`
  and the customer's SeedFi consent).

### 11.z Periculum credit score

- Statements are sent as **PDFs**, as the Bank's ARAF integration does: `PUT /statements` (multipart `File`,
  `Password`, `statementType`=BUSINESS) returns a statement key; `GET /statements/{key}` is polled until
  `processingStatus` is PROCESSED (or a failure such as ALTERED / INSUFFIENT BALANCE); `POST /creditscore/{key}` returns `{baseScore, rulesScore, calculatedScore, didPass, passReasons, failReasons, type}`.
  Scoring is retried 3 times, 5 s apart; if still not ready, the row is `STATEMENT_ONLY` and staff can **Retry score**.
- The JSON endpoints (`/statements/analytics`, `/verify/bvn/prevalidate`) returned HTTP 400 with an empty body for
  client `insights-sterlingbankng-api`; the PDF route is the one already used with this Periculum setup.
- **Test** (`POST /api/facilities/:id/periculum-credit-score/synthetic`): a generated PDF of six months of made-up business transactions,
  no customer data, needs only `PERICULUM_STAGING_APPROVED` and credentials.
- **Real** (`POST /api/facilities/:id/periculum-credit-score`): validated NGN statements of the application, business
  Periculum consent, `PERICULUM_REAL_STAGING_APPROVED=true`; once per 24 hours.
- Results in `periculum_credit_score_check` (migration 0024): immutable, advisory, no Data API access. Periculum's
  refusal messages are kept in short form with digits masked.
