# Credit360: SeedFi and Periculum integration readiness

Implementation branch: `feature/seedfi-periculum` (not Render's auto-deploying `main` branch).

## Verified on the Credit360 Render service

- `SEEDFI_API_KEY` is configured (presence only; secret value not read).
- `PERICULUM_API_KEY` is configured (presence only; secret value not read).
- No live or staging provider request has been made.

## Provider contract checkpoints

**SeedFi / SeedScore:** API key is present. The exact SeedScore host, route, request schema, authentication header, response schema, and assigned staging tenant must be confirmed before enabling calls. Do **not** guess API paths or submit real BVNs.

**Periculum Insights:** Public documentation describes OAuth 2.0 client-credentials authentication with `client_id` and `client_secret`. See <https://insights-periculum.readme.io/reference/authentication>. It also documents a transaction-analytics endpoint at <https://insights-periculum.readme.io/reference/business-transaction-analytics-request>. `PERICULUM_API_KEY` may belong to a different product/contract; do not automatically treat it as an OAuth token or secret.

## Proposed Render variables (do not put secret values in source control)

| Variable | Purpose |
|---|---|
| `SEEDFI_API_KEY` | Existing secret (configured) |
| `SEEDFI_BASE_URL` | Vendor-confirmed HTTPS staging host |
| `PERICULUM_API_KEY` | Existing credential; type pending confirmation |
| `PERICULUM_CLIENT_ID` | Only if Periculum confirms Insights OAuth |
| `PERICULUM_CLIENT_SECRET` | Only if Periculum confirms Insights OAuth |
| `PERICULUM_AUTH_URL` | Vendor-confirmed HTTPS OAuth token URL |
| `PERICULUM_BASE_URL` | Vendor-confirmed HTTPS staging API host |

`provider-readiness.ts` provides **non-secret** configuration diagnostics, not a credential or live connection test.

## Integration plan

1. Obtain provider tenant docs, authentication type, sandbox endpoint, example request/response, and consent/usage terms.
2. Implement isolated outbound HTTPS adapters with timeouts, safe error messages, response validation, and audited request references.
3. SeedFi: use an explicitly consented customer's verified identifiers to request available SeedScore information; map scores into configurable, human-reviewed credit-risk rules.
4. Periculum: send only verified and authorised business transactions or statements; store provider output separately from the application's existing analysis, with source, run date, and quality flags.
5. Protect staff-only initiation and reports; prohibit outbound calls in demo unless feature flags and consent are explicitly enabled. Never classify unknown results as 'good'.
6. Test using synthetic identities, check credit-usage costs and sandbox rate limits, review policy, then merge into `main` after an approved staging smoke test.

**Safety:** No customer data should be sent to vendors just because credentials were added. No finance approval decision should be made automatically from unvalidated scores.
