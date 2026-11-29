-- Rolls back 20270227100000_excluded_subject_purchase_voids: the table of the voids of the records of the purchases from an excluded subject, its
-- triggers and its function go (the records themselves, their invoices and the constancia are untouched).
-- WHAT IS LOST: nothing, because it REFUSES to run while a void exists: a void is the evidence that a record that may have been declared no longer
-- stands, and the table is append-only (it refuses DELETE and TRUNCATE). A person who really means to drop it moves the evidence out first and
-- removes it on purpose (disabling the triggers of the table, as the owner). With no void it is safe to run twice.
-- The table of the records must exist for the trigger and the index (a rollback of 20270215100000 goes after this one).
-- ORDER: roll this back before 20270215100000 (its table is named by this one).
BEGIN;
DO $$
DECLARE
  held boolean;
BEGIN
  -- The table is named only inside a statement run when it exists: a plain reference would fail to resolve on the second run
  IF to_regclass('excluded_subject_purchase_voids') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM excluded_subject_purchase_voids)' INTO held;
    IF held THEN
      RAISE EXCEPTION 'a void of a record of a purchase from an excluded subject exists: it is not dropped by a rollback';
    END IF;
  END IF;
END $$;
-- The uniqueness of the code goes back to the partial index. Named only inside statements run when the table of the records exists, so a second
-- run (or one after the rollback of that table) is a no-op. The table of the codes and its triggers go first.
DO $$
DECLARE
  held boolean;
BEGIN
  IF to_regclass('excluded_subject_purchases') IS NOT NULL THEN
    -- No record is written between the check of the repeated codes and the return of the unique index (the lock lasts until the rollback ends)
    EXECUTE 'LOCK TABLE excluded_subject_purchases IN SHARE ROW EXCLUSIVE MODE';
    -- A record captured again after its twin was voided repeats a code: the index cannot come back until one of them is dealt with
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM excluded_subject_purchases WHERE generation_code IS NOT NULL GROUP BY organization_id, generation_code HAVING count(*) > 1)' INTO held;
    IF held THEN
      RAISE EXCEPTION 'two records of an organization carry the same electronic document (one was voided and captured again): the unique index cannot be restored';
    END IF;
    EXECUTE 'DROP TRIGGER IF EXISTS trg_excluded_subject_purchases_hold_code ON excluded_subject_purchases';
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS "excluded_subject_purchases_organization_id_generation_code_key" ON "excluded_subject_purchases"("organization_id", "generation_code") WHERE "generation_code" IS NOT NULL';
  END IF;
END $$;
DROP TABLE IF EXISTS "excluded_subject_document_codes";
DROP FUNCTION IF EXISTS hold_excluded_subject_document_code();
DROP TABLE IF EXISTS "excluded_subject_purchase_voids";
DROP FUNCTION IF EXISTS release_excluded_subject_document_code();
DROP FUNCTION IF EXISTS forbid_excluded_subject_purchase_void_change();
COMMIT;
