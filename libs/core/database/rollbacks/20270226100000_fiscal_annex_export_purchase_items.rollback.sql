-- Rolls back 20270226100000_fiscal_annex_export_purchase_items: what the exported annexes 5 held goes with its table, its triggers and its
-- function (the records, the invoices and the headers of the constancia are untouched; the headers of annex 5 stay with no items). It keeps no
-- data the rest of the platform reads: the audit rows of the exports stay.
-- Safe to run twice. A table of the append-only kind refuses DELETE and TRUNCATE, never DROP.
BEGIN;
DROP TABLE IF EXISTS "fiscal_annex_export_purchase_items";
DROP FUNCTION IF EXISTS forbid_fiscal_annex_export_purchase_item_change();
COMMIT;
