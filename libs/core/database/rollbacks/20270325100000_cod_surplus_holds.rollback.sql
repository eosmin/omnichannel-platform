-- Rolls back 20270325100000_cod_surplus_holds: the cap of the connection, the table of the surplus holds, its triggers and functions, and the source
-- of their entries in the lists the journal checks.
-- WHAT IS LOST: nothing, because it REFUSES to run (and changes nothing) while any of these exists:
--   * an APPROVED or REJECTED hold with an entry (key 'line:<id>:surplus') in the journal: the journal is never rewritten, and the hold is the evidence of
--     why that entry exists; reverse the entry and stop posting it first;
--   * an entry or a posting failure whose source is a hold (the lists below would refuse them).
-- A pending hold alone is not evidence of anything the books hold (it is NOT in the books), but dropping it would forget a surplus nobody decided: it
-- refuses too, so a person decides it first. With none of that it is safe to run twice. The table is append-only (it refuses DELETE and TRUNCATE): a
-- person who really means to drop it moves the evidence out first and removes it on purpose (disabling the triggers of the table, as the owner).
BEGIN;
DO $$
DECLARE
  held boolean;
BEGIN
  -- The table is named only inside a statement run when it exists: a plain reference would fail to resolve on the second run
  IF to_regclass('cod_surplus_holds') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM cod_surplus_holds)' INTO held;
    IF held THEN
      RAISE EXCEPTION 'a surplus hold exists (pending, approved or rejected): it is not dropped by a rollback';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public.journal_entries WHERE source_type = 'cod_surplus_hold') THEN
    RAISE EXCEPTION 'an entry of a surplus decision exists: the journal is never rewritten';
  END IF;
END $$;
DELETE FROM public.finance_posting_failures WHERE source_type = 'cod_surplus_hold';
ALTER TABLE public.finance_posting_failures DROP CONSTRAINT IF EXISTS chk_finance_posting_failures_source_type;
ALTER TABLE public.finance_posting_failures
  ADD CONSTRAINT chk_finance_posting_failures_source_type CHECK (source_type IN (
    'order', 'shipment', 'remittance', 'return', 'inventory_movement', 'purchase_receipt', 'supplier_payment', 'supplier_payment_return',
    'carrier_guide_movement', 'finance_transaction', 'manual', 'transfer_line'
  ));
ALTER TABLE public.journal_entries DROP CONSTRAINT IF EXISTS chk_journal_entries_source_type;
ALTER TABLE public.journal_entries
  ADD CONSTRAINT chk_journal_entries_source_type CHECK (source_type IS NULL OR source_type IN (
    'order', 'shipment', 'remittance', 'return', 'inventory_movement', 'purchase_receipt', 'supplier_payment', 'supplier_payment_return',
    'carrier_guide_movement', 'finance_transaction', 'manual', 'transfer_line'
  ));
DROP TABLE IF EXISTS "cod_surplus_holds";
DROP FUNCTION IF EXISTS decide_cod_surplus_hold(text, text, text, text, text);
DROP FUNCTION IF EXISTS check_cod_surplus_hold_bound();
DROP FUNCTION IF EXISTS check_cod_surplus_hold_decision();
DROP FUNCTION IF EXISTS forbid_cod_surplus_hold_change();
ALTER TABLE public.carrier_connections DROP CONSTRAINT IF EXISTS "chk_carrier_connections_surplus_cap";
ALTER TABLE public.carrier_connections DROP COLUMN IF EXISTS "surplus_cap_cents";
COMMIT;
