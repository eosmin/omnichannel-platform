-- D16-B: a person gives a lot of a contingency up as an incident. A lot the authority never decided (its send answer was lost, it never finished, it
-- refused the lot for good) cannot be asked about forever. `abandoned` is a state that closes the lot like `processed` does: nothing is sent or asked
-- about it again, and its documents are decided one by one by the action that gives it up (the ones the authority holds are accepted, the others are
-- refused with the reason `batch_abandoned`, which leaves a way out for the person).
--  * `fiscal_contingency_batches.abandoned_at` and `abandon_reason`: the instant and why (a code of core, never data).
--  * the state check admits `abandoned` (a lot may be given up before it had a code: its send answer may have been lost).
--  * the guard of the lots: the guard of 20270214100000 with ONE change, `abandoned` is a state a pending or received lot may move to, and from
--    which nothing moves; the two columns never change once fixed.
-- No column is added to `fiscal_documents` and its guard is not touched.
-- Rollback: rollbacks/20270222100000_fiscal_batch_abandon.rollback.sql

ALTER TABLE "fiscal_contingency_batches" ADD COLUMN "abandoned_at" TIMESTAMP(3);
ALTER TABLE "fiscal_contingency_batches" ADD COLUMN "abandon_reason" TEXT;

ALTER TABLE "fiscal_contingency_batches" DROP CONSTRAINT "chk_fiscal_contingency_batches_state";
ALTER TABLE "fiscal_contingency_batches" ADD CONSTRAINT "chk_fiscal_contingency_batches_state" CHECK (
  ("status" = 'pending' AND "batch_code" IS NULL AND "processed_at" IS NULL AND "abandoned_at" IS NULL)
  OR ("status" = 'received' AND "batch_code" IS NOT NULL AND "sent_at" IS NOT NULL AND "processed_at" IS NULL AND "abandoned_at" IS NULL)
  OR ("status" = 'processed' AND "batch_code" IS NOT NULL AND "sent_at" IS NOT NULL AND "processed_at" IS NOT NULL AND "abandoned_at" IS NULL)
  OR ("status" = 'abandoned' AND "processed_at" IS NULL AND "abandoned_at" IS NOT NULL AND "abandon_reason" IS NOT NULL)
);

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
  -- A lot given up stays given up: nothing about it changes but `updated_at` (a late step of its own queue finds it closed)
  IF OLD.status = 'abandoned' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.abandoned_at IS DISTINCT FROM OLD.abandoned_at
       OR NEW.abandon_reason IS DISTINCT FROM OLD.abandon_reason
       OR NEW.batch_code IS DISTINCT FROM OLD.batch_code
       OR NEW.send_attempts IS DISTINCT FROM OLD.send_attempts
       OR NEW.consult_attempts IS DISTINCT FROM OLD.consult_attempts
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
       OR NEW.processed_at IS DISTINCT FROM OLD.processed_at
       OR NEW.consulted_at IS DISTINCT FROM OLD.consulted_at
       OR NEW.last_error IS DISTINCT FROM OLD.last_error
       OR NEW.response IS DISTINCT FROM OLD.response
     ) THEN
    RAISE EXCEPTION 'a fiscal contingency batch that was given up does not change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
