-- A failure of an automatic entry that a person decided to leave as it is (the payment of the order was refunded, so the sale of a
-- delivered order will never be posted and waiting changes nothing). The failure row is kept, closed (resolved_at is set, so the
-- close of a month, the list and the sweep read it as closed) and marked as dismissed with who, when and why.
ALTER TABLE finance_posting_failures
  ADD COLUMN dismissed_at TIMESTAMP(3),
  ADD COLUMN dismissed_by_user_id TEXT,
  ADD COLUMN dismissed_reason VARCHAR(500);

ALTER TABLE finance_posting_failures
  ADD CONSTRAINT finance_posting_failures_dismissal_complete CHECK (
    (dismissed_at IS NULL AND dismissed_by_user_id IS NULL AND dismissed_reason IS NULL)
    OR (dismissed_at IS NOT NULL AND dismissed_by_user_id IS NOT NULL AND length(btrim(dismissed_reason)) > 0
        AND resolved_at IS NOT NULL)
  );

-- The sweep reads what was dismissed for the organization: a partial index keeps that read short however long the history is
CREATE INDEX finance_posting_failures_dismissed_idx ON finance_posting_failures (organization_id) WHERE dismissed_at IS NOT NULL;

-- Only a failure of a refunded payment can be dismissed, and a dismissal is never taken back or rewritten: a trouble that was
-- dismissed stays dismissed (the services skip it) and the record of who decided it cannot be edited.
CREATE FUNCTION guard_finance_posting_failure_dismissal() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.dismissed_at IS NOT NULL THEN
      RAISE EXCEPTION 'FINANCE_POSTING_DISMISSAL_INVALID: a failure is dismissed after it exists';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.dismissed_at IS NOT NULL THEN
    IF NEW.dismissed_at IS DISTINCT FROM OLD.dismissed_at
       OR NEW.dismissed_by_user_id IS DISTINCT FROM OLD.dismissed_by_user_id
       OR NEW.dismissed_reason IS DISTINCT FROM OLD.dismissed_reason
       OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at
       OR NEW.reason IS DISTINCT FROM OLD.reason THEN
      RAISE EXCEPTION 'FINANCE_POSTING_DISMISSAL_FINAL: a dismissed failure is not changed';
    END IF;
  ELSIF NEW.dismissed_at IS NOT NULL THEN
    IF OLD.resolved_at IS NOT NULL OR OLD.reason IS DISTINCT FROM 'payment_refunded' THEN
      RAISE EXCEPTION 'FINANCE_POSTING_DISMISSAL_INVALID: only an open failure of a refunded payment can be dismissed';
    END IF;
    -- The person of the request (when the connection carries one) is the one who is recorded: a statement of the application cannot
    -- sign a dismissal with another id. No FK on purpose: the record outlives the account of the person.
    IF app_user_id() IS NOT NULL AND NEW.dismissed_by_user_id IS DISTINCT FROM app_user_id() THEN
      RAISE EXCEPTION 'FINANCE_POSTING_DISMISSAL_INVALID: a dismissal is signed by the person of the request';
    END IF;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION guard_finance_posting_failure_dismissal() FROM PUBLIC;

CREATE TRIGGER trg_finance_posting_failures_dismissal BEFORE INSERT OR UPDATE ON finance_posting_failures
  FOR EACH ROW EXECUTE FUNCTION guard_finance_posting_failure_dismissal();
