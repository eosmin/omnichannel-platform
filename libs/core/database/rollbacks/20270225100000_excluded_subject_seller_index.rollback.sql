-- Rolls back 20270225100000_excluded_subject_seller_index: the hash column, its index, its check and the function that writes it go, and the guard is
-- the one of 20270215100000 again (the seal alone changes through the door). Nothing else refers to them. Safe to run twice, with or without
-- rows, and when the table does not exist (the rollback of 20270215100000 ran first). The hashes can be made again from the sealed sellers.
BEGIN;
DROP FUNCTION IF EXISTS fiscal_index_excluded_subject(text, text, text, text);
DROP INDEX IF EXISTS "excluded_subject_purchases_org_seller_hash_idx";
ALTER TABLE IF EXISTS "excluded_subject_purchases" DROP CONSTRAINT IF EXISTS "chk_excluded_subject_purchases_seller_hash";
ALTER TABLE IF EXISTS "excluded_subject_purchases" DROP COLUMN IF EXISTS "seller_document_hash";
-- The guard of 20270215100000: only where the function exists (when that rollback ran first, the function is gone and stays gone)
DO $rollback$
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
              OLD.cost_type, OLD.created_by, OLD.created_at) THEN
            RETURN NEW;
          END IF;
        END IF;
      END IF;
      RAISE EXCEPTION 'EXCLUDED_SUBJECT_IMMUTABLE: a purchase from an excluded subject is never changed or deleted';
    END $guard$;
  END IF;
END
$rollback$;
COMMIT;
