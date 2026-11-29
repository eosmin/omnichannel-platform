-- Rolls back 20270301100000_excluded_subject_void_live_invoice_guard: the two triggers and their functions go. WHAT IS LOST: only the guard in the
-- database (the services still check); no row is touched. Safe to run twice, and after the rollback of the tables they are on.
BEGIN;
DO $$
BEGIN
  IF to_regclass('excluded_subject_purchase_voids') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS trg_excluded_subject_purchase_voids_no_live_invoice ON excluded_subject_purchase_voids';
  END IF;
  IF to_regclass('fiscal_documents') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS trg_fiscal_documents_no_invoice_of_voided_record ON fiscal_documents';
  END IF;
END $$;
DROP FUNCTION IF EXISTS guard_excluded_subject_void_live_invoice();
DROP FUNCTION IF EXISTS guard_excluded_subject_invoice_of_voided_record();
COMMIT;
