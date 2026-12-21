# Credit360 Demo — isolated from production

## Live resource inventory (8 December 2026)

| Resource | Demo | Production (never modify during testing) |
| --- | --- | --- |
| Source | `demo/credit360-seedfi-periculum` | GitHub `main`; Vercel frontend currently on an earlier commit |
| Frontend and API | [credit360-demo.onrender.com](https://credit360-demo.onrender.com) — Render service `srv-dcbumvjm8hqs73bbe7h0` | [oyinda-ten.vercel.app](https://oyinda-ten.vercel.app), [credit360.onrender.com](https://credit360.onrender.com) |
| Postgres | Render `credit360-demo-db`, `dpg-dcbumhflk1mc73fonmdg-a`, `credit360_demo_db` | Supabase `buhofufmmhzpkpajxvwr` |
| Region / cost | Both demo services Frankfurt / Render free | Unchanged |
| Database expiration | **2027-01-07** (Render free Postgres; migrate or replace before expiry) | Unchanged |
| Provider traffic | Mock by default, vendor sandbox disabled | Unchanged |

Supabase creation was rejected owing to overdue invoices, so the demo uses its **own Render Postgres** instead. This is **not** a new Supabase project. Demo Render service auto-deployment is intentionally disabled.

## Current deployment blocker

The first demo deploy failed at startup because `DATABASE_URL`, `HMAC_KEY`, and `DATA_KEY` were absent at deploy start. `HMAC_KEY` and `DATA_KEY` have since been saved as service environment variables. The remaining **missing key** is `DATABASE_URL`. The Render connector cannot retrieve the Postgres connection credential; do not copy production credentials, and do not put passwords in GitHub or chat.

Secure, one-time owner setup:

1. Open [Render demo database](https://dashboard.render.com/d/dpg-dcbumhflk1mc73fonmdg-a). Copy the **Internal Database URL** from its connection panel.
2. Open [Render demo service](https://dashboard.render.com/web/srv-dcbumvjm8hqs73bbe7h0) → Environment. Create `DATABASE_URL` with that value. Save and deploy.
3. The startup guard requires `DEMO_ISOLATION_REQUIRED=true`, `DEMO_DATABASE_PROVIDER=render`, `DEMO_RENDER_DATABASE_ID=dpg-dcbumhflk1mc73fonmdg-a`, `APP_ENV=staging`, `SEED_DEMO_DATA=true`. It rejects any unrelated hostname, database name or database username, including production Supabase.
4. Verify [demo health](https://credit360-demo.onrender.com/health/ready), migrations through `0019_periculum_analytics.sql`, synthetic demo data, separate staff/customer logins and absence of shared credentials.
5. Run mock provider smoke tests. Obtain approved SeedFi and Periculum *sandbox-only* credentials and synthetic samples; enable each real-staging feature gate only after bank/provider authorisation, and verify external result history and staff dashboard.

## Nonproduction environment variables

Set on `credit360-demo` only:

| Key | Value |
| --- | --- |
| `APP_ENV` | `staging` |
| `SEED_DEMO_DATA` | `true` |
| `DEMO_ISOLATION_REQUIRED` | `true` |
| `DEMO_DATABASE_PROVIDER` | `render` |
| `DEMO_RENDER_DATABASE_ID` | `dpg-dcbumhflk1mc73fonmdg-a` |
| `DATABASE_URL` | **Internal Database URL** from demo Render Postgres (**not yet set**) |
| `WEB_ORIGIN` | `https://credit360-demo.onrender.com` |
| `PROCESS_TYPE` | `all` |
| `DATABASE_POOL_MAX` | `5` |
| `STORAGE_BACKEND` | `local` (temporary demo uploads; free service may reset disk) |
| `STAFF_AUTH_MODE` | `local` |
| `DEMO_SMS_PROVIDER` | `mock` |
| `COOKIE_SECURE` | `true` |
| `HMAC_KEY`, `DATA_KEY`, `DEMO_STAFF_PASSWORD` | Independent demo-only secrets, stored in Render Environment, never GitHub |
| `CBA_MODE`, `IDENTITY_MODE`, `MESSAGING_MODE`, `BUREAU_MODE`, `RARORAC_MODE`, `AV_MODE` | `mock` |
| `SEEDFI_STAGING_APPROVED`, `SEEDFI_REAL_STAGING_APPROVED`, `PERICULUM_STAGING_APPROVED`, `PERICULUM_REAL_STAGING_APPROVED` | `false` until authorised |

## Release policy

**Demo passing CI or mock smoke tests is not evidence of real provider compatibility.** Verify real sandbox responses before any live release. Never merge demo-only data, seeded credentials or configuration into production. Maintain separate databases, storage, vendor credentials and signing keys. Production promotion requires a reviewed code diff, migration plan, verified provider permissions, rollback plan and explicit release authorisation.

CI run [48051166325](https://github.com/pmtoje/Oyinda/actions/runs/48051166325) passed on the demo branch; this checks code and browser tests against a throwaway GitHub Actions database, **not** the Render demo deployment.
