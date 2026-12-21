# SeedFi integration in Credit360 — staging-safe milestone

This implementation reuses the documented SeedFi Loan Engine contract from the ARAF repository. It does **not** migrate or query the Altbank-Wakeel Supabase organization. Credit360 keeps its existing database, approval workflow, and bank-staff Credit tab.

## Implemented

- Typed Seed Score applicant payload with required fields and local phone-number normalization.
- HTTPS-only staging client with X-API-Key authentication; currently restricted to the SeedFi staging host.
- Parser for overall and reviewed Seed Score (280–800), history flags, response components and explicit synthetic provenance.
- Staff-gated `POST /api/facilities/:id/seedfi-synthetic-check` action and visible UI on the current Credit tab.
- Synthetic test results recorded in the existing `bureau_check` table as `mode='MOCK'`, provider `SeedFi (STAGING TEST)` and `decisionEligible=false`.
- Failed or non-synthetic provider results are never treated as a credit score or an approval.
- Offline tests for request payload, range validation, staging restriction, and consent gating.

## Staging configuration (Render staging service only)

Configure in the staging service's secret environment variables:

- `APP_ENV=staging`
- `SEEDFI_STAGING_APPROVED=true` — turn on only after the bank authorizes staging testing
- `SEEDFI_API_KEY` — staging credential; do not publish it
- `SEEDFI_BASE_URL=https://stg-loan-engine.theseedfi.com` (optional, currently defaults to that staging host)
- `SEEDFI_TEST_BVNS` — comma-separated *vendor-approved synthetic* BVNs only
- `SEEDFI_TEST_APPLICANT_JSON` — synthetic identity object with `customerId`, `firstName`, `lastName`, `bvn`, `dateOfBirth`, `phoneNumber`, `gender`, optional `loanDurationMonths`

Do not put these values into GitHub or any frontend configuration. Do **not** turn this staging action on in the production Render service. Never use a real person's identifier in the staging fixture.

The resulting button is shown only to staff with `bureau.request` permission, after the staging environment is explicitly enabled. Run it using the existing credit view for a test facility. A successful synthetic check appears in the existing bureau table, clearly marked as a mock/staging record.

## Not implemented; required before live customer credit checks

1. Credit-check-specific consent capture, recorded by the applicant or authorized representative. Existing identity verification consent does not cover bureau checks automatically.
2. Applicant demographic provenance, authorization for transmission, validity and re-check policy.
3. A real SeedFi provider-backed bureau adapter under a deliberately controlled non-mock mode, with credential rotation, retry/idempotency, classification, audit, and customer/privacy review.
4. Formal Credit360 credit policy and score bands; do not automatically apply ARAF's lending thresholds.
5. Approved end-to-end testing with provider-supplied synthetic identities and confirmed response formats.

Never silently fall back from unavailable provider results to a favourable mock credit score. The synthetic route is a connectivity test, not a lending decision.
