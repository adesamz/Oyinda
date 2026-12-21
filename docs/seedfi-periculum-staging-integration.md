# Credit360 — SeedFi and Periculum staging integration specification

**Scope:** Credit360 DEMO/staging only. Never reuse production API credentials or transfer real customer personal/financial records into staging.

## Current implementation

- Credit bureau requests: `POST /api/facilities/:id/bureau-checks` in `apps/api/src/modules/analysis/credit-routes.ts`, currently backed by `MockBureau` when `BUREAU_MODE=mock`.
- Bank-statement ingestion, parsing, approval: `apps/api/src/modules/analysis/statement-routes.ts`.
- Bank-statement calculations: `apps/api/src/modules/analysis/statement-analysis.ts`.
- Adapter boundary: `apps/api/src/integrations/types.ts` and `index.ts`.
- Approval decisions: workflow engine with role permissions, credit limits, prerequisite validation and audit trail.

## Provider responsibilities (pending contractual confirmation)

| Capability | Initial owner | Integration touchpoint |
| --- | --- | --- |
| Credit history / bureau report (business, director/promoter) | SeedFi staging **only if the contracted API exposes it** | `BureauAdapter.businessReport / individualReport` and existing `bureau_check` audit trail |
| Credit scoring | SeedFi or Periculum (choose contracted entitlement) | Supplement, never automatically replace, Credit360's internal scorecards |
| Business proceeds, inflows, expense classifications | Periculum Insights | Statement analytics enrichment, linked to validated `bank_statement` records |
| Transaction analysis | Periculum Insights | `POST /statements/transaction-analytics`; provider-owned staging base URL must be confirmed |
| Affordability and debt-service coverage | Periculum Insights + Credit360 rules | Distinguish provider metrics from internal calculations |
| Decision recommendation | Credit360 staff/workflow | Retain human authority, audit, segregation of duties and conditions |

## Periculum published contract

- Docs: https://insights-periculum.readme.io/reference/authentication
- OAuth 2.0 client credentials; request `client_id` and `client_secret` from provider staging dashboard. Verify authorization server URL and token scope.
- Business transaction analytics sample: https://insights-periculum.readme.io/reference/business-transaction-analytics-request
- `POST /statements/transaction-analytics` with authorization bearer token. Sample payload wraps customer ID/type and transaction array under `output`. Fields documented: `transactionDate`, `details`, `amount`, `type`; validate business customerType and units with staging API.
- Periculum also documents `POST /statements/analytics` with `statementType=business`, format-specific JSON/PDF, and response metrics such as `average_monthly_credits`, `average_monthly_debits`, `total_credit_turnover`, `total_debit_turnover`, `valid_credit`. Confirm exact schema before binding.
- URLs shown in public docs are not proof that those hosts are designated staging hosts. **Do not send staging data to public examples without provider confirmation.**

## SeedFi

Public product pages advertise a loan engine with credit data, scoring and statement analysis. No authenticated staging API specification has been provided or independently verified. Require provider-issued Swagger/OpenAPI/Postman collection, staging base URL, auth scheme, report mapping, price/limits, callback format and test identities. Do not invent HTTP endpoints.

## Credential/activation checklist

1. Provider-specific staging base URL, auth URL, token/client credentials or API key (configure through Render secret environment variables; never paste credentials into source code or logs).
2. Confirm endpoints subscribed for business bureau, individual bureau, affordability, transaction analytics and statement analytics. Not all SeedFi/Periculum products may be in contract.
3. Verify only fictional/synthetic demo identifiers and customer-owned statement fixtures. No real BVN/NIN, bank account data, credit reports or sensitive files without bank-approved handling arrangements.
4. Use a separate provider service class per adapter with explicit opt-in feature flag; preserve mock as default until staging credential and sandbox tests succeed.
5. Enforce least-privilege staff permissions and customer/facility ownership on every request, and require data-processing purpose/consent controls.
6. Store provider, mode, request reference, time, status, version and redacted/masked report summary; encrypt any sensitive details, impose retention limits, and never log access tokens, complete identifiers or bank-statement payloads.
7. Timeouts, idempotency, bounded retries only for safe operations, rate limits, replay-safe signed webhooks if used, provider outage behavior marked **FAILED/UNAVAILABLE**, not a clean/approved report.
8. Map results to Credit360's credit-check and statement pages with source/provider labels. Keep operator review and audit trail, never auto-approve from a single vendor's score.
9. Test each staging adapter against a documented synthetic test case, plus authentication failure, slow response, malformed response, API error and duplicate report.
10. Preserve DEMO/production separation: credentials, databases, URLs, feature flags and releases; require explicit signoff before any production switch.

**Current status:** Specification only; no outbound provider calls, no credentials, no production changes.
