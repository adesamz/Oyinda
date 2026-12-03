-- Start-up initialisation progress (DEMO data stages, administrator bootstrap). Lets an interrupted run resume
-- instead of being mistaken for a finished one, and lets operators see what is incomplete.
CREATE TABLE initialisation_state (
  stage       text PRIMARY KEY,
  status      text NOT NULL CHECK (status IN ('COMPLETE','FAILED','SKIPPED')),
  detail      text,
  attempts    integer NOT NULL DEFAULT 1,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
