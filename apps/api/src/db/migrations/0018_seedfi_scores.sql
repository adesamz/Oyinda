-- SeedFi Seed Score is not a credit bureau report and must never satisfy BUREAU prerequisites.
-- No Data API access: these records are accessed only by the authenticated Credit360 API.
CREATE TABLE public.seedfi_score_consent (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  facility_id uuid NOT NULL REFERENCES public.facility_request(id),
  customer_id uuid NOT NULL REFERENCES public.customer(id),
  party_id uuid NOT NULL REFERENCES public.business_party(id),
  wording_version text NOT NULL CHECK (wording_version = 'SEEDFI_SCORE_V1'),
  phone_enc text NOT NULL,
  gender text NOT NULL CHECK (gender IN ('male','female')),
  given_by uuid NOT NULL REFERENCES public.customer_user(id),
  authority_confirmed boolean NOT NULL CHECK (authority_confirmed),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX seedfi_consent_lookup ON public.seedfi_score_consent(facility_id,party_id,created_at DESC);
CREATE TABLE public.seedfi_score_check (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  facility_id uuid NOT NULL REFERENCES public.facility_request(id),
  customer_id uuid NOT NULL REFERENCES public.customer(id),
  party_id uuid REFERENCES public.business_party(id),
  consent_id uuid REFERENCES public.seedfi_score_consent(id),
  synthetic boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK(status IN ('COMPLETED','FAILED','PROVIDER_UNAVAILABLE')),
  reviewed_score numeric(6,2),
  overall_score numeric(6,2),
  has_credit_history boolean,
  valid_until date,
  dummy_data boolean NOT NULL DEFAULT false,
  requested_by uuid NOT NULL REFERENCES public.app_user(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  error_code text,
  CHECK (synthetic OR (party_id IS NOT NULL AND consent_id IS NOT NULL)),
  CHECK (synthetic OR dummy_data = false),
  CHECK (status <> 'COMPLETED' OR (reviewed_score BETWEEN 280 AND 800 AND overall_score BETWEEN 280 AND 800))
);
CREATE INDEX seedfi_score_facility ON public.seedfi_score_check(facility_id,created_at DESC);
CREATE UNIQUE INDEX seedfi_score_once_daily ON public.seedfi_score_check(facility_id,party_id,((created_at AT TIME ZONE 'UTC')::date))
  WHERE synthetic=false AND status='COMPLETED';
ALTER TABLE public.seedfi_score_consent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seedfi_score_check ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.seedfi_score_consent, public.seedfi_score_check FROM PUBLIC;
-- Supabase defines anon/authenticated. Vanilla PostgreSQL in CI does not: revoke only when present.
DO $seedfi$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL ON public.seedfi_score_consent, public.seedfi_score_check FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.seedfi_score_consent, public.seedfi_score_check FROM authenticated';
  END IF;
END;
$seedfi$;
CREATE TRIGGER seedfi_score_immutable BEFORE UPDATE OR DELETE ON public.seedfi_score_check
  FOR EACH ROW EXECUTE FUNCTION gz_forbid_mutation();
