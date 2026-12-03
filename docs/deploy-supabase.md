# Deploying Credit360 with Supabase

A hosted **DEMO / NON-PRODUCTION** deployment. Supabase holds the database and the document files, and its dashboard
(Supabase Studio) is the database interface. The application itself (the API, the web app and the background worker)
runs as a container on Render, deployed from GitHub.

```
Browser ──HTTPS──▶ Render: Credit360 container ──TLS, certificate verified──▶ Supabase Postgres  (Studio = DB interface)
                   (API + web app + worker)     ──HTTPS, service key────────▶ Supabase Storage   (private bucket)
```

Why not Supabase alone: Supabase hosts Postgres, storage and short-lived Edge Functions (Deno). Credit360 is a
long-running Node server with a background worker, so it needs a container host. Render is used here because it
deploys from GitHub with the `render.yaml` in this repository. The image (`Dockerfile`) runs anywhere that runs
containers: Railway, Fly.io, Google Cloud Run, Azure Container Apps, or the Bank's own platform.

## 1. Supabase project

1. In Supabase, **New project**. Choose a strong database password and keep it. Pick a region, and use the same or the
   nearest region on Render in step 2.
2. **Database connection string.** Click **Connect** at the top of the project. Under **Session pooler**, copy the URI.
   It looks like `postgresql://postgres.<project-ref>:[YOUR-PASSWORD]@aws-0-<region>.pooler.supabase.com:5432/postgres`.
   Put your database password in place of `[YOUR-PASSWORD]`. Use the session pooler: it works over IPv4, which Render
   needs, and it supports everything the worker uses. Do not use the transaction pooler (port 6543).
3. **Server certificate.** **Project Settings → Database → SSL Configuration → Download certificate.** Open the file in a
   text editor; you will paste its whole contents (from `-----BEGIN CERTIFICATE-----` to `-----END CERTIFICATE-----`).
   With it, Credit360 verifies it is talking to your Supabase database, not just that the line is encrypted.
4. **Enforce TLS.** On the same page, turn on **Enforce SSL on incoming connections**.
5. **Project URL and secret key.** **Project Settings → API Keys** (or **Data API**). Copy the **Project URL**
   (`https://<project-ref>.supabase.co`) and the **service_role** key (or a **secret** key). This key is used only by
   the server for document storage. Never put it in the browser or in the repository.

Nothing else needs creating by hand. On first start Credit360 creates its tables and a private `credit360-documents`
storage bucket.

## 2. Set up the database

Two ways. 2a gives the schema and configuration only; 2b also loads the DEMO data. You can run 2b after 2a.

### 2a. Paste one SQL script (quickest, no demo data)

1. Open [`deploy/supabase-setup.sql`](../deploy/supabase-setup.sql) on GitHub and click **Raw**, or **Download raw
   file**. Select all and copy.
2. In Supabase, open **SQL Editor → New query**, paste, and click **Run**.
3. It takes a few seconds and creates the 89 tables, the baseline configuration (roles, permissions, products,
   workflow and approval rules, notification templates, with their audit trail), and the Data API lockdown. If any
   statement fails, nothing is changed. Running it a second time stops with "Credit360 is already set up".

It holds no customer data and no secrets. The DEMO customers and staff are encrypted with your own `DATA_KEY`, so they
cannot be in a shared script: they load when the app first starts (`SEED_DEMO_DATA=true` in `render.yaml`), or run the
GitHub Action below with **Load the DEMO users and data** ticked (it skips the parts already in place).

### 2b. GitHub Action (includes the DEMO data)

The **Supabase database setup** GitHub Action creates the tables, locks down Supabase's Data API (section 5), loads
the DEMO data and checks the result. Afterwards the whole database can be browsed in Supabase Studio, before the app
is hosted anywhere.

1. **Make two keys.** Each must be 32 random bytes, base64-encoded (44 characters ending in `=`). Either:
   - Terminal (Mac or Linux): run `openssl rand -base64 32` twice; or
   - Browser: open any page, press F12, choose **Console**, and run this twice:
     `btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))`

   One is `HMAC_KEY`, the other `DATA_KEY`. Store both in your password manager now. **Without `DATA_KEY`, encrypted
   fields (BVN, NIN, MFA secrets) and every stored document cannot be read.**
2. **Add repository secrets.** On GitHub, open the repository → **Settings → Secrets and variables → Actions → New
   repository secret**, and add these seven, one at a time:

   | Secret | Value |
   |---|---|
   | `DATABASE_URL` | The session pooler URI from step 1.2, password filled in |
   | `DATABASE_SSL_CA` | The certificate contents from step 1.3 |
   | `SUPABASE_URL` | The Project URL from step 1.5 |
   | `SUPABASE_SERVICE_ROLE_KEY` | The service_role or secret key from step 1.5 |
   | `HMAC_KEY` | The first key |
   | `DATA_KEY` | The second key |
   | `MOCK_AD_DEMO_PASSWORD` | A password of at least 12 characters for the DEMO staff accounts |

   GitHub encrypts secrets and hides them in logs. Nobody, including the person who added them, can read them back.
3. **Run it.** Open the **Actions** tab → **Supabase database setup** (left-hand list) → **Run workflow** → keep
   **Load the DEMO users and data** ticked → **Run workflow**. It takes about three minutes.
4. **Read the result.** Open the run, then the **Check the database** step. A good result ends with
   `All checks passed.` and shows 89 tables, 89 with row-level security, 0 Data API grants, 32 staff users, 1 customer,
   3 facility requests, 30 documents, and a private storage bucket. If a step fails, its log says which secret or
   setting is wrong; no secret values are printed.

The Action is safe to run again: applied migrations and existing DEMO data are skipped. Run it after pulling new
migrations if the app is not hosted yet.

## 3. Render service (from GitHub)

1. In Render, **New → Blueprint**, connect GitHub if asked, and pick this repository and the branch to deploy.
2. Render reads `render.yaml` and asks for these values:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | The session pooler URI from step 1.2, password filled in |
   | `DATABASE_SSL_CA` | The certificate contents from step 1.3 |
   | `SUPABASE_URL` | The Project URL from step 1.5 |
   | `SUPABASE_SERVICE_ROLE_KEY` | The service_role or secret key from step 1.5 |
   | `WEB_ORIGIN` | The service's address, e.g. `https://credit360.onrender.com`. If you do not know it yet, enter a placeholder, deploy, then set the real address under **Environment** and redeploy |
   | `MOCK_AD_DEMO_PASSWORD` | The same value as the GitHub secret (used only for directory sign-in) |
   | `DEMO_STAFF_PASSWORD` | A temporary password for the DEMO staff accounts (section 3a). Make it in a password manager: at least 14 characters, with upper and lower case, a digit and a symbol, and no staff name in it |
   | `HMAC_KEY`, `DATA_KEY` | The same two keys as the GitHub secrets from step 2. Different keys cannot read the data |

   `render.yaml` also sets `APP_ENV=staging`, `STAFF_AUTH_MODE=local`, `BOOTSTRAP_ADMIN_USERNAME=demo.superadmin`,
   `SEED_DEMO_DATA=true`, `DATABASE_POOL_MAX=5`, `PROCESS_TYPE=all` and `STORAGE_BACKEND=supabase`. A service created by
   hand (not from the Blueprint) needs these set too. The container refuses to start without `APP_ENV` and `WEB_ORIGIN`.

3. **Apply.** The first deploy builds the image, applies any new migrations, and starts the web app and the worker.
   If you skipped step 2, it also creates the tables and loads the DEMO data. Open the service's address when the deploy shows **Live**.

### 3a. Staff sign-in on the hosted demo

The hosted demo has no Active Directory, so staff sign in with a Credit360 password and an authenticator app
(`STAFF_AUTH_MODE=local`). Passwords are stored only as salted scrypt hashes, under the staff password policy, history
and lockout rules. MFA is required for everyone: the first sign-in shows a QR code to enrol an authenticator (Google
Authenticator, Microsoft Authenticator, 1Password …). No password is in the repository or the logs.

- **DEMO staff accounts** (`demo.rm`, `demo.analyst`, `demo.admin` … see the README). On start-up, each DEMO account that
  has never had a password is given `DEMO_STAFF_PASSWORD`. Accounts that already have one are never changed, so a
  password a tester changes is kept. To read it: Render → the service → **Environment** → `DEMO_STAFF_PASSWORD` → the
  eye icon. Only people with access to the Render service can see it.
- **The first administrator** (`demo.superadmin`, from `BOOTSTRAP_ADMIN_USERNAME`) never gets a shared password. While
  it has none, start-up sends it a single-use activation link, valid for 72 hours (a restart does not send another
  while one is valid). With messaging mocked, the message is stored instead of sent: Supabase → **Table Editor** →
  `mock_outbox` → the newest row for `demo.superadmin@altbank.demo` → copy the address from `body`, open it, and
  choose a password. If the link expires, restart the service to get a new one.
- **Further staff** are created by an administrator under **Control Centre → Users**, with role changes approved by a
  second administrator (maker-checker). Each new person gets their own activation link.
- If no administrator can sign in at all (for example a new database without DEMO data), set
  `BOOTSTRAP_ADMIN_USERNAME`, `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_NAME` to create one SUPER_ADMIN account,
  which then receives an activation link. It is never used to add roles to an existing account.

### 3b. Checking start-up

Each start logs `[init]` lines (Render → the service → **Logs**): migrations, the Data API lockdown, DEMO staff
passwords, each DEMO data stage, and the administrator bootstrap, ending with `[init] complete`. If an optional step
fails, the log says `[init] INCOMPLETE: <stage>` with a short reason (never a password, key or connection string), the
application starts anyway, and the next start resumes from the failed step without repeating or removing what is done.
Only a database that cannot be migrated stops the start. Progress is in the `initialisation_state` table.

Every later push to that branch redeploys automatically. New database migrations run on start-up, before the app takes
traffic. The README's demo walkthrough lists the DEMO sign-ins.

The `starter` plan keeps the service running. The free plan works for a short look, but it sleeps when idle, which
also pauses the worker (SLA timers, notifications, document checks). Supabase's free plan pauses a project after a week
without activity; resume it from the dashboard.

## 4. The database interface: Supabase Studio

Everything is in the Supabase dashboard for the project:

- **Table Editor**: browse every table. Start with `customer`, `facility_request`, `workflow_task`, `audit_log`,
  `document_version` and `notification`.
- **SQL Editor**: ad-hoc queries and saved reports.
- **Database → Roles / Backups**: access and point-in-time recovery (paid plans).
- **Storage → credit360-documents**: the document files. They are encrypted by Credit360 before upload, so they cannot
  be opened from here; download them through the app.
- **Logs** and **Reports**: database load and slow queries.

Use Studio to **read**. Changing business data there bypasses Credit360's validation, approval workflow, maker-checker
controls and audit trail. Make changes through the app; keep direct edits for an emergency, with a record of why.

Fields marked sensitive (BVN, NIN, MFA secrets) appear as ciphertext (`v1.local-v1....`). That is intended.

For colleagues who need to query the data without being able to change it, run this once in the SQL Editor, with a
password of your own, and give them a connection string with this user:

```sql
CREATE ROLE credit360_readonly LOGIN PASSWORD 'choose-a-long-password' NOINHERIT;
GRANT USAGE ON SCHEMA public TO credit360_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO credit360_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO credit360_readonly;
```

## 5. Security notes

- **Supabase Data API lockdown.** Supabase publishes tables in the `public` schema through an HTTP API (PostgREST) to
  anyone holding the project's public `anon` key. Credit360 does not use that API. After every migration it switches on
  row-level security on every table with no policies, and removes all privileges on tables, sequences and functions
  from the `anon`, `authenticated` and `service_role` roles, including for tables created later. The app connects as
  the table owner and is unaffected. Supabase's Security Advisor will list "RLS enabled, no policy" as information; that
  is the intended state. You can also switch the Data API off in **Project Settings → Data API**.
- **Database TLS.** With `DATABASE_SSL_CA` set, the server certificate is verified and a connection to anything else is
  refused.
- **Documents.** Encrypted with a per-file key before upload (AES-256-GCM, key wrapped with `DATA_KEY`). The bucket is
  created private, and the app refuses to use it if it is ever made public.
- **Still a demo.** `APP_ENV=staging` keeps the DEMO banner on and all integrations (core banking, identity,
  directory, bureau, messaging, antivirus) in mock mode. A production deployment needs the live integrations, the
  Bank's key management instead of `DATA_KEY`, and the controls in `production-readiness.md`. Supabase as a production
  database for the Bank is a decision for the Bank (data residency, CBN and NDPA requirements).

## 6. Other settings

| Variable | Default | Purpose |
|---|---|---|
| `PROCESS_TYPE` | `all` | `all`: API, web and worker in one container. For more capacity, run one service with `web` and another with `worker` |
| `SEED_DEMO_DATA` | `false` (`true` in `render.yaml`) | Load baseline configuration and DEMO data on start-up; resumes where it stopped and skips what is present. DEMO data is refused in production |
| `DATABASE_POOL_MAX` | `5` behind the Supabase pooler, otherwise `20` | Connections per process. Keep the total within the Supabase pooler's limit for your compute size (about 15 on the smallest) |
| `STAFF_AUTH_MODE` | `directory` (`local` in `render.yaml`) | `local`: Credit360 password + MFA (section 3a). `directory`: Active Directory (mocked here, `MOCK_AD_DEMO_PASSWORD`) |
| `DEMO_STAFF_PASSWORD` | none | `local` only, non-production: temporary password for DEMO staff accounts without one. Refused in production |
| `BOOTSTRAP_ADMIN_USERNAME` | none (`demo.superadmin` in `render.yaml`) | `local` only: the administrator who receives an activation link at start-up while they have no password |
| `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_NAME` | none | Create that administrator (SUPER_ADMIN) only if no administrator can sign in |
| `STORAGE_BACKEND` | `local` | `supabase` for Supabase Storage |
| `SUPABASE_STORAGE_BUCKET` | `credit360-documents` | Bucket name |

## Supabase's GitHub integration

Supabase can link a project to GitHub to apply migrations from a `supabase/migrations` folder. Credit360 does not need
it: the app applies its own migrations (in `apps/api/src/db/migrations`) when each deploy starts, and records them in
`schema_migration`. Keep the GitHub integration off for this project, or leave it without a `supabase/` folder, so
that only one tool changes the schema.
