# Credit360 by AltBank — SeedFi + Periculum staging completion

## Scope implemented

- SeedFi Seed Score: purpose-specific customer/promoter consent, verified BVN prerequisite, staff-only advisory scoring, immutable history, customer revocation, no bureau-check side effects.
- Periculum Insights: separate business-level consent and revocation, staff readiness and history, validated NGN statement transaction mapping, client-credentials OAuth, and provider analytics stored separately from Credit360 internal statement analysis.
- Neither provider's result authorises lending, replaces credit bureau checks, or triggers automatic approval.

## Deployment prerequisites (not verified by repository CI)

1. Create an **isolated staging** application and database. **Do not** attach this to the live Render Credit360 service or the existing production Supabase database.
2. Apply pending migrations `0018_seedfi_scores.sql` and `0019_periculum_analytics.sql` through the normal migrator. The one-time `deploy/supabase-setup.sql` script is ONLY for a NEW empty Supabase project, never an existing database.
3. Keep credentials in server-side deployment settings, never the browser, GitHub or logs. Confirm staging endpoint and tenant contract with each provider. Staging approval must be recorded by the bank.
4. Configure SeedFi:
   - `APP_ENV=staging`, `SEEDFI_STAGING_APPROVED=true`, `SEEDFI_REAL_STAGING_APPROVED=true` only when bank-authorised.
   - `SEEDFI_API_KEY`, verified `SEEDFI_BASE_URL=https://stg-loan-engine.theseedfi.com`.
   - Synthetic-only SeedFi test route additionally requires the vendor-approved test applicant data specified by `docs/seedfi-credit360-completion-handoff.md`.
5. Configure Periculum:
   - `APP_ENV=staging`, `PERICULUM_STAGING_APPROVED=true`, `PERICULUM_REAL_STAGING_APPROVED=true` only when bank-authorised.
   - `PERICULUM_CLIENT_ID`, `PERICULUM_CLIENT_SECRET`, `PERICULUM_AUTH_URL`, `PERICULUM_BASE_URL` confirmed by the vendor.
   - A legacy `PERICULUM_API_KEY` **cannot substitute** for OAuth credentials.
   - Confirm the vendor's staging host, API scope, accepted business transaction format, usage/billing terms, test tenants, and consent language before any actual data disclosure.
6. Use **approved synthetic businesses and identity fixtures** in staging first. Exercise consent, revocation, incomplete identity/statement refusal, provider error, duplicates, and success path. Check API-side audit events and staff UI.
7. Confirm staff roles have `bureau.request` (SeedFi) and `financials.validate` (Periculum) and facility-scoped access.
8. Only after passing full GitHub CI (including browser tests), isolated staging integration, data protection review and bank approval should a release be considered for `main`.

## Periculum provider contract

- Published business transaction analytics: `POST /statements/transaction-analytics`.
- OAuth 2 client credentials; exact staging token URL must be supplied by the provider.
- Request object: `{ output: { customerId, customerType: 'BUSINESS', transactions: [{ transactionDate, details, amount, type }] } }`.
- Metrics: `average_monthly_credits`, `average_monthly_debits`, `total_credit_turnover`, `total_debit_turnover`, `no_transacting_months` and optional provider `uuid`. Raw provider response and bank account numbers are not saved to the Periculum check table.
- Only validated, unambiguous NGN transactions scoped to the facility may be sent; maximum 10,000 in one request, no third-party call without consent and explicit staging gates.
- Provider documentation:
  - https://insights-periculum.readme.io/reference/authentication
  - https://insights-periculum.readme.io/reference/business-transaction-analytics-request
  - https://insights-periculum.readme.io/reference/business-transaction-analytics-response

## Explicit exclusions

No production deployment, no production Supabase changes, no actual BVNs or customer statements sent to either vendor, no verified provider response, and no automatic credit decision. Database migrations are code-complete but must be applied and tested on a separate staging project.
