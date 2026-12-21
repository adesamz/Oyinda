# Credit360 — SeedFi staging integration handoff (8 December 2026)

Implementation branch: `feature/seedfi-credit360-wiring-20261208`. Draft PR: #4.

## What is wired
- Existing business/individual **bureau checks** continue to use the bureau adapter and are not modified.
- **SeedFi Seed Score** now has its own consent history and score table, separate from `bureau_check`. Synthetic test records cannot satisfy the bureau prerequisite.
- Customer facility overview now offers purpose-specific, versioned SeedFi consent and withdrawal. It captures a promoter phone and gender needed by the provider, encrypts the phone and associates consent with a facility and subject.
- Staff Credit Intelligence displays consent readiness, score history and a scoring action. A completed verified BVN verification is a prerequisite.
- SeedFi request uses the existing staging adapter with an approved HTTPS host. No SeedFi score can automatically approve a facility.

## Deployment checklist — DO NOT activate on the existing production Render service
1. Review and test PR #4; run `pnpm install --frozen-lockfile && pnpm typecheck && pnpm test && pnpm build` with a disposable Postgres test database.
2. Apply migration `0018_seedfi_scores.sql` in a **non-production** database and verify RLS, table constraints, policy status, consent/revocation, and that bureau prerequisites ignore SeedFi synthetic scores.
3. Provision a dedicated non-production Render API service linked to this branch and a non-production database. The existing `credit360` Render service follows `main`; do not point it at this work branch.
4. Configure server-side keys only: `APP_ENV=staging`, `SEEDFI_API_KEY` (staging credential), `SEEDFI_STAGING_APPROVED=true`, optionally `SEEDFI_BASE_URL=https://stg-loan-engine.theseedfi.com`. The production main service currently lists `SEEDFI_API_KEY` but that alone is not proof of a working staging credential.
5. Synthetic connectivity test: set `SEEDFI_TEST_APPLICANT_JSON` and `SEEDFI_TEST_BVNS` using ONLY SeedFi-authorised synthetic identities and verify the returned `is_dummy_data` flag. This path never uses applicant data.
6. Only after explicit bank authorisation and documented consent policy, set `SEEDFI_REAL_STAGING_APPROVED=true` on the dedicated staging service. This separate flag is OFF by default.
7. Record consent through the customer portal, verify promoter BVN and identity fields, then request a staging Seed Score as a permitted staff user; check an entry appears under SeedFi history, **not** credit bureau checks.
8. Test provider denial, timeout, malformed scores, duplicate submissions and revocation. Ensure all attempts are audited without raw BVNs, tokens or provider response bodies.
9. Do not promote to production until legal/privacy/security review, provider contract and Credit360 lending score policy are formally approved.

## Known limitations
- No approved vendor-synthetic test was executed in this change.
- No real customer score was requested or saved.
- Code was committed and Vercel preview build status was inspected, but full backend integration tests and database migration tests have not been executed.
- Periculum statement analytics remains a separate integration and is not switched on by this SeedFi change.
