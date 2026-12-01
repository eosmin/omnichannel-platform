-- GUARD: it REFUSES (RAISE EXCEPTION with the count) while rows exist that the rollback would lose or misread; a person decides about them first.
-- Rolls back 20270221100000_orders_exchange_credit_mode: drops the mode of the credit of a replacement order.
-- WHAT IS LOST: which replacements were booked at the full price. After it every order reads as 'net' again, so a replacement already posted
-- 'gross' (its sale entry and its fiscal document at the full price) would be read net by the books, the VAT report and the sweep, and disagree
-- with what was posted. Roll back only before any replacement was made in 'gross', or move those entries out on purpose first (a reversal does not clear the guard). Safe to run twice.
-- ORDER: roll the code back with this script or after it (the code reads the column).
BEGIN;
-- A guard that waits for a writer holds the locks it already took: every wait of this script (the guard and the DDL after it) gives up after 10 seconds (the whole script is one
-- transaction, so nothing is half done) and a person runs it again. Every guard of this family takes its locks in one fixed order (the table names in C order) so two of them never wait on each other.
SET LOCAL lock_timeout = '10s';
-- Refuses while a replacement booked 'gross' has anything posted: without the column it would be read 'net' and the books, the VAT report
-- and the sweep would disagree with the entry (and the fiscal document) already made. The posted work is compared, not only counted:
-- a 'gross' replacement with no sale entry and no fiscal document changes nothing that was posted and does not stop the rollback.
DO $guard$
DECLARE
  gross bigint := 0;
  posted bigint := 0;
  legs text[] := ARRAY[]::text[];
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.orders') AND attname = 'exchange_credit_mode' AND NOT attisdropped) THEN
    -- Each place a posting can live is locked and read only if it still exists (a second run, or a database where it already went, must not fail).
    -- The order of the locks is the fixed one of the family: fiscal_documents, journal_entries, orders
    IF to_regclass('public.fiscal_documents') IS NOT NULL THEN
      EXECUTE 'LOCK TABLE public.fiscal_documents IN SHARE ROW EXCLUSIVE MODE';
      legs := array_append(legs, 'EXISTS (SELECT 1 FROM public.fiscal_documents d WHERE d.order_id = o.id)');
    END IF;
    IF to_regclass('public.journal_entries') IS NOT NULL THEN
      EXECUTE 'LOCK TABLE public.journal_entries IN SHARE ROW EXCLUSIVE MODE';
      legs := array_append(legs, 'EXISTS (SELECT 1 FROM public.journal_entries j WHERE j.idempotency_key = ''order:'' || o.id || '':sale'')');
    END IF;
    EXECUTE 'LOCK TABLE public.orders IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT count(*) FROM public.orders WHERE exchange_credit_mode = ''gross''' INTO gross;
    IF cardinality(legs) > 0 THEN
      EXECUTE 'SELECT count(*) FROM public.orders o WHERE o.exchange_credit_mode = ''gross'' AND (' || array_to_string(legs, ' OR ') || ')' INTO posted;
    END IF;
    IF posted > 0 THEN
      RAISE EXCEPTION '% replacement order(s) booked gross have a posted sale entry or fiscal document (% gross in all): a reversal does not clear this: the person moves them out on purpose first (a decision, not a script)', posted, gross;
    END IF;
  END IF;
END
$guard$;

ALTER TABLE IF EXISTS "orders" DROP CONSTRAINT IF EXISTS "orders_exchange_credit_mode_check";
ALTER TABLE IF EXISTS "orders" DROP COLUMN IF EXISTS "exchange_credit_mode";

COMMIT;
