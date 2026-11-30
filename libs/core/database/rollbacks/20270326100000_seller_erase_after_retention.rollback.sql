-- Rolls back 20270326100000_seller_erase_after_retention: the erasure functions, the door, the column and its check go, and the guard is the one of
-- 20270225100000 again (the re-seal and the index doors).
-- WHAT IS LOST: nothing, because it REFUSES to run while ONE row is erased: an erased seller cannot come back (the seal is gone), and dropping the
-- date would leave an empty seal with no mark that says why, which every reader would take for damage. Archive the evidence of the erasures (the
-- audit entries) and decide on purpose. With no erased row it is safe to run twice.
-- ORDER: roll this back BEFORE 20270225100000.
BEGIN;
DO $guard$
DECLARE
  held boolean;
BEGIN
  -- Dynamic, so a second run (the column is gone) is not planned against a column that does not exist
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'excluded_subject_purchases' AND column_name = 'seller_erased_at') THEN
    -- No erasure runs between the check and the end of the rollback
    EXECUTE 'LOCK TABLE public.excluded_subject_purchases IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.excluded_subject_purchases WHERE seller_erased_at IS NOT NULL)' INTO held;
    IF held THEN
      RAISE EXCEPTION 'a seller of a purchase from an excluded subject is erased: an erasure cannot be rolled back, decide it on purpose';
    END IF;
  END IF;
END
$guard$;
-- The guard of 20270225100000 (only where the function exists: after the rollback of that migration it must not come back)
DO $restore$
BEGIN
  IF to_regprocedure('public.guard_excluded_subject_purchase()') IS NOT NULL THEN
    CREATE OR REPLACE FUNCTION public.guard_excluded_subject_purchase() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = pg_catalog, public, pg_temp AS $guard$
    BEGIN
      IF TG_OP = 'UPDATE' THEN
        IF public.fiscal_reseal_door_open() THEN
          IF (NEW.id, NEW.organization_id, NEW.client_key, NEW.purchased_on, NEW.seller_document_type, NEW.document_series, NEW.generation_code,
              NEW.amount_cents, NEW.vat_withheld_cents, NEW.income_tax_withheld_cents, NEW.operation_type, NEW.expense_class, NEW.sector,
              NEW.cost_type, NEW.created_by, NEW.created_at)
             IS NOT DISTINCT FROM
             (OLD.id, OLD.organization_id, OLD.client_key, OLD.purchased_on, OLD.seller_document_type, OLD.document_series, OLD.generation_code,
              OLD.amount_cents, OLD.vat_withheld_cents, OLD.income_tax_withheld_cents, OLD.operation_type, OLD.expense_class, OLD.sector,
              OLD.cost_type, OLD.created_by, OLD.created_at)
             AND (NEW.seller_encrypted IS NOT DISTINCT FROM OLD.seller_encrypted
                  OR NEW.seller_document_hash IS NOT DISTINCT FROM OLD.seller_document_hash) THEN
            RETURN NEW;
          END IF;
        END IF;
      END IF;
      RAISE EXCEPTION 'EXCLUDED_SUBJECT_IMMUTABLE: a purchase from an excluded subject is never changed or deleted';
    END $guard$;
  END IF;
END
$restore$;
DROP FUNCTION IF EXISTS fiscal_erase_seller_after_retention(text, text);
DROP FUNCTION IF EXISTS fiscal_seller_erase_due_hashes(text, text, integer);
DROP FUNCTION IF EXISTS fiscal_seller_index_unsettled(text);
DROP FUNCTION IF EXISTS fiscal_seller_erase_door_open();
ALTER TABLE IF EXISTS "excluded_subject_purchases" DROP CONSTRAINT IF EXISTS "chk_excluded_subject_purchases_seller_erased";
-- The shape check of 20270215100000 again (no row is erased here: the guard above refused otherwise), only where the table is
DO $shape$
BEGIN
  IF to_regclass('public.excluded_subject_purchases') IS NOT NULL THEN
    ALTER TABLE public.excluded_subject_purchases DROP CONSTRAINT IF EXISTS chk_excluded_subject_purchases_seller;
    ALTER TABLE public.excluded_subject_purchases ADD CONSTRAINT chk_excluded_subject_purchases_seller CHECK (fiscal_reseal_shape_ok(seller_encrypted));
  END IF;
END
$shape$;
ALTER TABLE IF EXISTS "excluded_subject_purchases" DROP COLUMN IF EXISTS "seller_erased_at";
COMMIT;
