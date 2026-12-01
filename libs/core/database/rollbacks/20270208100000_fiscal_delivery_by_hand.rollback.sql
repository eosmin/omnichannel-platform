-- GUARD: it REFUSES (RAISE EXCEPTION with the count) while rows exist that the rollback would lose or misread; a person decides about them first.
-- To clear it a person decides each hand delivery (reset it to not_sent with the audit trail kept, or keep the migration); never an ad-hoc DELETE of the rows.
-- Rolls back 20270208100000_fiscal_delivery_by_hand: a delivery recorded by hand is never reset by this script: the guard below refuses while one exists (reopening the duty it closed is a decision of a person;
-- the audit log keeps who closed it). With none, it drops the columns and puts the old check back. Safe to run twice: every drop says IF EXISTS, and the
-- old check is put back after the new one is removed. The whole script is one transaction.
-- ORDER: roll the code back with this script or after it (the code reads the columns).
BEGIN;
-- A guard that waits for a writer holds the locks it already took: every wait of this script (the guard and the DDL after it) gives up after 10 seconds (the whole script is one
-- transaction, so nothing is half done) and a person runs it again. Every guard of this family takes its locks in one fixed order (the table names in C order) so two of them never wait on each other.
SET LOCAL lock_timeout = '10s';
-- Refuses while a delivery recorded by hand exists: the script would reopen the duty it closed
DO $guard$
DECLARE
  held bigint := 0;
BEGIN
  IF to_regclass('public.fiscal_deliveries') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.fiscal_deliveries') AND attname = 'hand_means' AND NOT attisdropped) THEN
    EXECUTE 'LOCK TABLE public.fiscal_deliveries IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT count(*) FROM public.fiscal_deliveries WHERE route = ''manual''' INTO held;
    IF held > 0 THEN
      RAISE EXCEPTION '% delivery(ies) recorded by hand exist: a rollback would reopen the duty each one closed', held;
    END IF;
  END IF;
END
$guard$;

ALTER TABLE "fiscal_deliveries" DROP CONSTRAINT IF EXISTS "chk_fiscal_deliveries_outcome";
ALTER TABLE "fiscal_deliveries" ADD CONSTRAINT "chk_fiscal_deliveries_outcome" CHECK (
  (status = 'sent' AND route IN ('channel', 'email') AND reason IS NULL)
  OR (status = 'not_sent' AND route = 'none'
      AND reason IN ('no_channel', 'files_unavailable', 'too_large', 'customer_erased'))
);

ALTER TABLE "fiscal_deliveries"
    DROP COLUMN IF EXISTS "hand_means",
    DROP COLUMN IF EXISTS "handed_over_by",
    DROP COLUMN IF EXISTS "handed_over_at";
COMMIT;
