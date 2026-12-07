-- VIRTUAL / DEMO general ledger for disbursements. Double-entry: every journal's debits equal its credits (checked
-- in the application when posting). Journals and entries are insert-only, so a posted payout cannot be altered.
CREATE TABLE ledger_account (
  code        text PRIMARY KEY,
  name        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('ASSET','LIABILITY','EQUITY')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_journal (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference        text NOT NULL UNIQUE,
  disbursement_id  uuid UNIQUE REFERENCES disbursement(id),
  narrative        text NOT NULL,
  posted_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_entry (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id    uuid NOT NULL REFERENCES ledger_journal(id),
  account_code  text NOT NULL REFERENCES ledger_account(code),
  side          text NOT NULL CHECK (side IN ('DEBIT','CREDIT')),
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  counterparty  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ledger_entry_account_idx ON ledger_entry(account_code, created_at);

CREATE FUNCTION ledger_no_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger records are insert-only';
END;
$$;

CREATE TRIGGER ledger_entry_immutable BEFORE UPDATE OR DELETE ON ledger_entry
  FOR EACH ROW EXECUTE FUNCTION ledger_no_change();
CREATE TRIGGER ledger_journal_immutable BEFORE UPDATE OR DELETE ON ledger_journal
  FOR EACH ROW EXECUTE FUNCTION ledger_no_change();
