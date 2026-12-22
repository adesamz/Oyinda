-- SeedFi statement analysis + affordability (staging, SeedFi-published synthetic personas only).
-- Advisory only: never a credit decision, never Credit360's own statement analysis. No Data API access.
CREATE TABLE public.seedfi_affordability_check (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  facility_id uuid NOT NULL REFERENCES public.facility_request(id),
  customer_id uuid NOT NULL REFERENCES public.customer(id),
  synthetic boolean NOT NULL DEFAULT true CHECK (synthetic),
  persona text NOT NULL CHECK (persona IN ('FULL_HISTORY','SHORT_HISTORY')),
  status text NOT NULL CHECK (status IN ('COMPLETED','INSUFFICIENT_HISTORY','FAILED')),
  analysis_id text,
  average_monthly_income numeric(18,2),
  months_found integer,
  has_gambling_activity boolean,
  loan_amount numeric(18,2) NOT NULL CHECK (loan_amount > 0),
  loan_term_months integer NOT NULL CHECK (loan_term_months BETWEEN 1 AND 360),
  interest_rate numeric(6,3) NOT NULL CHECK (interest_rate >= 0 AND interest_rate <= 100),
  affordability_score numeric(6,2) CHECK (affordability_score BETWEEN 0 AND 100),
  affordability_decision text CHECK (affordability_decision IN ('approve','review','decline')),
  dti numeric(10,4),
  repayment_capacity numeric(18,2),
  suggested_loan_amount numeric(18,2),
  provider_message text,
  error_code text,
  requested_by uuid NOT NULL REFERENCES public.app_user(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'COMPLETED' OR (affordability_score IS NOT NULL AND affordability_decision IS NOT NULL))
);
CREATE INDEX seedfi_affordability_facility ON public.seedfi_affordability_check(facility_id, created_at DESC);
ALTER TABLE public.seedfi_affordability_check ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.seedfi_affordability_check FROM PUBLIC;
DO $seedfi_aff$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL ON public.seedfi_affordability_check FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.seedfi_affordability_check FROM authenticated';
  END IF;
END;
$seedfi_aff$;
CREATE TRIGGER seedfi_affordability_immutable BEFORE UPDATE OR DELETE ON public.seedfi_affordability_check
  FOR EACH ROW EXECUTE FUNCTION gz_forbid_mutation();
