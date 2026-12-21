-- Periculum Insights transaction analytics: separate consent and advisory provider results.
-- Never counts as a bureau report or an automated lending decision.
CREATE TABLE public.periculum_statement_consent (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 facility_id uuid NOT NULL REFERENCES public.facility_request(id),
 customer_id uuid NOT NULL REFERENCES public.customer(id),
 wording_version text NOT NULL CHECK (wording_version='PERICULUM_STATEMENT_V1'),
 given_by uuid NOT NULL REFERENCES public.customer_user(id),
 authority_confirmed boolean NOT NULL CHECK (authority_confirmed),
 created_at timestamptz NOT NULL DEFAULT now(),
 revoked_at timestamptz
);
CREATE INDEX periculum_consent_facility ON public.periculum_statement_consent(facility_id,created_at DESC);
CREATE TABLE public.periculum_analytics_check (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 facility_id uuid NOT NULL REFERENCES public.facility_request(id),
 customer_id uuid NOT NULL REFERENCES public.customer(id),
 consent_id uuid REFERENCES public.periculum_statement_consent(id),
 status text NOT NULL CHECK(status IN ('COMPLETED','PROVIDER_UNAVAILABLE','INVALID_RESPONSE')),
 synthetic boolean NOT NULL DEFAULT false,
 transaction_count integer NOT NULL DEFAULT 0 CHECK(transaction_count>=0),
 statement_count integer NOT NULL DEFAULT 0 CHECK(statement_count>=0),
 average_monthly_credits numeric(20,2),
 average_monthly_debits numeric(20,2),
 total_credit_turnover numeric(20,2),
 total_debit_turnover numeric(20,2),
 months_analysed integer,
 provider_reference text,
 error_code text,
 requested_by uuid NOT NULL REFERENCES public.app_user(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK (synthetic OR consent_id IS NOT NULL),
 CHECK (status<>'COMPLETED' OR (average_monthly_credits IS NOT NULL AND average_monthly_debits IS NOT NULL))
);
CREATE INDEX periculum_check_facility ON public.periculum_analytics_check(facility_id,created_at DESC);
ALTER TABLE public.periculum_statement_consent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.periculum_analytics_check ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.periculum_statement_consent, public.periculum_analytics_check FROM PUBLIC;
DO $periculum$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
   EXECUTE 'REVOKE ALL ON public.periculum_statement_consent, public.periculum_analytics_check FROM anon';
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
   EXECUTE 'REVOKE ALL ON public.periculum_statement_consent, public.periculum_analytics_check FROM authenticated';
 END IF;
END;
$periculum$;
CREATE TRIGGER periculum_analytics_immutable BEFORE UPDATE OR DELETE ON public.periculum_analytics_check
 FOR EACH ROW EXECUTE FUNCTION gz_forbid_mutation();
