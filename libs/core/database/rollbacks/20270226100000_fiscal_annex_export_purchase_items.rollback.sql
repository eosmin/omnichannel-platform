-- Rolls back 20270226100000_fiscal_annex_export_purchase_items: the items of the constancia of the exported annexes 5 go with their table, their
-- triggers and their function (the records, the invoices and the headers of the constancia are untouched; the headers of annex 5 stay with no items).
-- WHAT IS LOST: nothing, because it REFUSES to run while an item exists: the constancia is the evidence of what a filed month held, and the table
-- is append-only (it refuses DELETE and TRUNCATE), so a person who really means to drop it first moves the evidence out and removes it on purpose
-- (disabling the triggers of the table, as the owner). With no item it is safe to run twice.
-- ORDER: roll this back before 20270218100000 and 20270215100000 (their tables are named by this one).
BEGIN;
DO $$
DECLARE
  held boolean;
BEGIN
  -- The table is named only inside a statement run when it exists: a plain reference would fail to resolve on the second run
  IF to_regclass('fiscal_annex_export_purchase_items') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM fiscal_annex_export_purchase_items)' INTO held;
    IF held THEN
      RAISE EXCEPTION 'the constancia of an exported annex 5 exists: its items are not dropped by a rollback';
    END IF;
  END IF;
END $$;
DROP TABLE IF EXISTS "fiscal_annex_export_purchase_items";
DROP FUNCTION IF EXISTS forbid_fiscal_annex_export_purchase_item_change();
COMMIT;
