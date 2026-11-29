-- Rolls back 20270320100000_finance_posting_failure_dismissal: the guard, the index and the three columns go.
-- WHAT IS LOST: nothing, because it REFUSES to run while a failure was dismissed: who dismissed it, when and why is the record of an
-- accounting decision and is not dropped by a rollback (and the old recordFailure and sweep would reopen those failures and block the
-- close of the month again). Archive the dismissals with the accountant first (a decision, not a script). Safe to run twice (a second
-- run finds the columns gone and does not read them).
-- ORDER: roll the code back before this script (the code writes the columns).
BEGIN;
DO $$
DECLARE
  held boolean;
BEGIN
  IF to_regclass('public.finance_posting_failures') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'finance_posting_failures' AND column_name = 'dismissed_at'
     ) THEN
    -- Dynamic, so that a second run (the column is gone) is not planned against it
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.finance_posting_failures WHERE dismissed_at IS NOT NULL)' INTO held;
    IF held THEN
      RAISE EXCEPTION 'finance_posting_failures holds a dismissed failure: it is the record of a decision and is not dropped by a rollback; archive it first'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
END $$;
DO $$
BEGIN
  IF to_regclass('finance_posting_failures') IS NOT NULL THEN
    EXECUTE 'DROP INDEX IF EXISTS finance_posting_failures_dismissed_idx';
    EXECUTE 'DROP TRIGGER IF EXISTS trg_finance_posting_failures_dismissal ON finance_posting_failures';
    EXECUTE 'ALTER TABLE finance_posting_failures DROP CONSTRAINT IF EXISTS finance_posting_failures_dismissal_complete';
    EXECUTE 'ALTER TABLE finance_posting_failures DROP COLUMN IF EXISTS dismissed_at, DROP COLUMN IF EXISTS dismissed_by_user_id, DROP COLUMN IF EXISTS dismissed_reason';
  END IF;
END $$;
DROP FUNCTION IF EXISTS guard_finance_posting_failure_dismissal();
COMMIT;
