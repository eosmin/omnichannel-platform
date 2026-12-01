-- GUARD: it REFUSES (RAISE EXCEPTION with the count) while rows exist that the rollback would lose or misread; a person decides about them first.
-- Rolls back 20270221100000_orders_exchange_credit_mode: drops the mode of the credit of a replacement order.
-- WHAT IS LOST: which replacements were booked at the full price. After it every order reads as 'net' again, so a replacement already posted
-- 'gross' (its sale entry and its fiscal document at the full price) would be read net by the books, the VAT report and the sweep, and disagree
-- with what was posted. Roll back only before any replacement was made in 'gross', or reverse those entries by hand first. Safe to run twice.
-- ORDER: roll the code back with this script or after it (the code reads the column).
BEGIN;
-- Refuses while a replacement booked 'gross' has anything posted: without the column it would be read 'net' and the books, the VAT report
-- and the sweep would disagree with the entry (and the fiscal document) already made. The posted work is compared, not only counted:
-- a 'gross' replacement with no sale entry and no fiscal document changes nothing that was posted and does not stop the rollback.
DO $guard$
DECLARE
  gross bigint := 0;
  posted bigint := 0;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.orders') AND attname = 'exchange_credit_mode' AND NOT attisdropped) THEN
    EXECUTE 'LOCK TABLE public.orders IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT count(*) FROM public.orders WHERE exchange_credit_mode = ''gross''' INTO gross;
    EXECUTE 'SELECT count(*) FROM public.orders o WHERE o.exchange_credit_mode = ''gross'' AND ('
         || 'EXISTS (SELECT 1 FROM public.journal_entries j WHERE j.idempotency_key = ''order:'' || o.id || '':sale'') '
         || 'OR EXISTS (SELECT 1 FROM public.fiscal_documents d WHERE d.order_id = o.id))' INTO posted;
    IF posted > 0 THEN
      RAISE EXCEPTION '% replacement order(s) booked gross have a posted sale entry or fiscal document (% gross in all): a reversal does not clear this: the person moves them out on purpose first (a decision, not a script)', posted, gross;
    END IF;
  END IF;
END
$guard$;

ALTER TABLE IF EXISTS "orders" DROP CONSTRAINT IF EXISTS "orders_exchange_credit_mode_check";
ALTER TABLE IF EXISTS "orders" DROP COLUMN IF EXISTS "exchange_credit_mode";

COMMIT;
