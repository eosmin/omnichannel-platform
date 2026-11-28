-- Rolls back 20270222100000_fiscal_batch_abandon: removes the state `abandoned` of the lots of a contingency and its two columns, and gives the
-- guard of the lots the form of 20270214100000.
-- WHAT IS LOST: nothing, because it REFUSES to run while a lot was given up (the instant, the reason and the documents refused with `batch_abandoned` are
-- the fiscal record of what the person decided: keep it or move it by hand first). With no lot given up it is safe to run twice.
-- ORDER: roll the code back with this script or after it (the code reads the columns).
BEGIN;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'fiscal_contingency_batches' AND column_name = 'abandoned_at'
  ) AND EXISTS (SELECT 1 FROM fiscal_contingency_batches WHERE status = 'abandoned') THEN
    RAISE EXCEPTION 'a lot of a contingency was given up: its record is not dropped by a rollback';
  END IF;
END $$;

ALTER TABLE IF EXISTS "fiscal_contingency_batches" DROP CONSTRAINT IF EXISTS "chk_fiscal_contingency_batches_state";
ALTER TABLE IF EXISTS "fiscal_contingency_batches" DROP COLUMN IF EXISTS "abandoned_at";
ALTER TABLE IF EXISTS "fiscal_contingency_batches" DROP COLUMN IF EXISTS "abandon_reason";
DO $$
BEGIN
  IF to_regclass('public.fiscal_contingency_batches') IS NOT NULL THEN
    ALTER TABLE "fiscal_contingency_batches" ADD CONSTRAINT "chk_fiscal_contingency_batches_state" CHECK (
      ("status" = 'pending' AND "batch_code" IS NULL AND "processed_at" IS NULL)
      OR ("status" = 'received' AND "batch_code" IS NOT NULL AND "sent_at" IS NOT NULL AND "processed_at" IS NULL)
      OR ("status" = 'processed' AND "batch_code" IS NOT NULL AND "sent_at" IS NOT NULL AND "processed_at" IS NOT NULL)
    );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION fiscal_contingency_batch_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a fiscal contingency batch is never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.contingency_id IS DISTINCT FROM OLD.contingency_id
     OR NEW.sequence IS DISTINCT FROM OLD.sequence
     OR NEW.send_id IS DISTINCT FROM OLD.send_id
     OR NEW.document_count IS DISTINCT FROM OLD.document_count THEN
    RAISE EXCEPTION 'a fiscal contingency batch keeps what it was made with' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.batch_code IS NOT NULL AND NEW.batch_code IS DISTINCT FROM OLD.batch_code THEN
    RAISE EXCEPTION 'the code the authority gave a batch does not change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (OLD.status = 'received' AND NEW.status = 'pending')
     OR (OLD.status = 'processed' AND NEW.status <> 'processed')
     OR (OLD.status = 'pending' AND NEW.status = 'processed') THEN
    RAISE EXCEPTION 'a fiscal contingency batch only moves forward' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
COMMIT;
