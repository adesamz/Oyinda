-- SeedFi statement analysis for real customers, via SeedFi's "sterling" provider and the customer's
-- Alternative Bank account number already held by Credit360. Requires a specific business consent,
-- separate from SeedFi Seed Score and Periculum consents. Advisory only. No Data API access.
CREATE TABLE public.seedfi_statement_consent (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  facility_id uuid NOT NULL REFERENCES public.facility_request(id),
  customer_id uuid NOT NULL REFERENCES public.customer(id),
  wording_version text NOT NULL CHECK (wording_version = 'SEEDFI_STATEMENT_V1'),
  given_by uuid NOT NULL REFERENCES public.customer_user(id),
  authority_confirmed boolean NOT NULL CHECK (authority_confirmed),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX seedfi_statement_consent_lookup ON public.seedfi_statement_consent(facility_id, customer_id, created_at DESC);

-- Real-customer results share the advisory table with synthetic tests, each kind clearly marked.
ALTER TABLE public.seedfi_affordability_check DROP CONSTRAINT seedfi_affordability_check_synthetic_check;
ALTER TABLE public.seedfi_affordability_check DROP CONSTRAINT seedfi_affordability_check_persona_check;
ALTER TABLE public.seedfi_affordability_check ALTER COLUMN persona DROP NOT NULL;
ALTER TABLE public.seedfi_affordability_check
  ADD COLUMN consent_id uuid REFERENCES public.seedfi_statement_consent(id),
  ADD COLUMN statement_provider text NOT NULL DEFAULT 'mono' CHECK (statement_provider IN ('mono','sterling')),
  ADD COLUMN account_last4 text CHECK (account_last4 IS NULL OR account_last4 ~ '^[0-9]{4}$'),
  ADD COLUMN period_start date,
  ADD COLUMN period_end date,
  ADD CONSTRAINT seedfi_affordability_kind CHECK (
    (synthetic AND persona IN ('FULL_HISTORY','SHORT_HISTORY') AND consent_id IS NULL)
    OR (NOT synthetic AND persona IS NULL AND consent_id IS NOT NULL AND statement_provider = 'sterling' AND account_last4 IS NOT NULL));

ALTER TABLE public.seedfi_statement_consent ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.seedfi_statement_consent FROM PUBLIC;
DO $seedfi_stmt$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL ON public.seedfi_statement_consent FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.seedfi_statement_consent FROM authenticated';
  END IF;
END;
$seedfi_stmt$;
