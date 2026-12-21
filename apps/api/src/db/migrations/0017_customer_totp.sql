-- Persistent, per-customer authenticator enrolment. Never store QR secrets in plaintext.
ALTER TABLE public.customer_user
 ADD COLUMN IF NOT EXISTS mfa_secret_enc text,
 ADD COLUMN IF NOT EXISTS mfa_pending_secret_enc text,
 ADD COLUMN IF NOT EXISTS mfa_enrolled_at timestamptz,
 ADD COLUMN IF NOT EXISTS mfa_last_step bigint;
