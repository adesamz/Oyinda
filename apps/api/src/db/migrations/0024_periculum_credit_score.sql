-- Periculum credit score (JSON statement analytics -> statement key -> /creditscore/{key}).
-- Advisory only: never a bureau report, never an automated lending decision. No Data API access.
CREATE TABLE public.periculum_credit_score_check (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  facility_id uuid NOT NULL REFERENCES public.facility_request(id),
  customer_id uuid NOT NULL REFERENCES public.customer(id),
  synthetic boolean NOT NULL,
  consent_id uuid REFERENCES public.periculum_statement_consent(id),
  status text NOT NULL CHECK (status IN ('COMPLETED','STATEMENT_ONLY','FAILED')),
  failed_step text CHECK (failed_step IS NULL OR failed_step IN ('ANALYTICS','CREDIT_SCORE')),
  statement_key bigint,
  transaction_count integer NOT NULL DEFAULT 0 CHECK (transaction_count >= 0),
  base_score numeric(10,2),
  rules_score numeric(10,2),
  calculated_score numeric(10,2),
  did_pass boolean,
  pass_count integer,
  fail_count integer,
  scorecard_type text,
  error_code text,
  requested_by uuid NOT NULL REFERENCES public.app_user(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (synthetic OR consent_id IS NOT NULL),
  CHECK (status <> 'COMPLETED' OR calculated_score IS NOT NULL)
);
CREATE INDEX periculum_credit_score_facility ON public.periculum_credit_score_check(facility_id, created_at DESC);
ALTER TABLE public.periculum_credit_score_check ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.periculum_credit_score_check FROM PUBLIC;
DO $per_score$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL ON public.periculum_credit_score_check FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.periculum_credit_score_check FROM authenticated';
  END IF;
END;
$per_score$;
CREATE TRIGGER periculum_credit_score_immutable BEFORE UPDATE OR DELETE ON public.periculum_credit_score_check
  FOR EACH ROW EXECUTE FUNCTION gz_forbid_mutation();
