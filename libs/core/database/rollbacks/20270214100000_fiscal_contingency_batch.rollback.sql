-- GUARD: it REFUSES (RAISE EXCEPTION with the count) while rows exist that the rollback would lose or misread; a person decides about them first.
-- The paragraphs below say what is lost once a person has moved the evidence out on purpose: while the rows exist the script refuses and changes nothing.
-- Rolls back 20270214100000_fiscal_contingency_batch: drops the lots of a contingency and the column that points at them, and gives the guard the form of 20270213100000.
-- WHAT IS LOST: the record of every lot sent since the migration (its code, its attempts, what the authority answered). The documents stay with
-- the verdict they already have (accepted or refused); one still held in a lot goes back to being held by its contingency, and NOTHING queues it: after the rollback an operator
-- asks the release again for each reported contingency (the daily check of stalled documents lists them) inside the window of 72 hours. The authority keeps the lots and their codes. Safe to run twice.
-- ORDER: roll the code back with this script or after it (the code reads the table and the column).
BEGIN;
-- A guard that waits for a writer holds the locks it already took: every wait of this script (the guard and the DDL after it) gives up after 10 seconds (the whole script is one
-- transaction, so nothing is half done) and a person runs it again. Every guard of this family takes its locks in one fixed order (the table names in C order) so two of them never wait on each other.
SET LOCAL lock_timeout = '10s';
-- Refuses while a lot or a document held in one exists: the lot is the record of what the authority answered
DO $guard$
DECLARE
  lots bigint := 0;
  docs bigint := 0;
BEGIN
  IF to_regclass('public.fiscal_contingency_batches') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.fiscal_contingency_batches IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT count(*) FROM public.fiscal_contingency_batches' INTO lots;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.fiscal_documents') AND attname = 'batch_id' AND NOT attisdropped) THEN
    EXECUTE 'LOCK TABLE public.fiscal_documents IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT count(*) FROM public.fiscal_documents WHERE batch_id IS NOT NULL' INTO docs;
  END IF;
  IF lots > 0 OR docs > 0 THEN
    RAISE EXCEPTION 'a contingency lot exists (% lot(s), % document(s) held in one): it is legal evidence and is not dropped by a rollback', lots, docs;
  END IF;
END
$guard$;
CREATE OR REPLACE FUNCTION fiscal_document_guard() RETURNS trigger
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a fiscal document is never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.status IN ('accepted', 'voided') AND NEW.claim_token IS NOT NULL THEN
    RAISE EXCEPTION 'a decided fiscal document holds no claim token' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status IN ('accepted', 'voided') THEN
    -- The re-seal of a rotation of the key (Step 7.3-S11b): the one door that lets a DECIDED document (accepted or voided) change, and it
    -- changes the three sealed columns and the three masked ones, and nothing else. The door is open only for a statement that runs as the owner of the function that
    -- opens it (fiscal_reseal_document, a SECURITY DEFINER callable by the worker): another role that sets the same setting by hand still
    -- runs as itself, so the whole row is compared as before. The row is compared whole, so a column added later is never forgotten.
    IF fiscal_reseal_door_open() THEN
      IF NEW.status IS DISTINCT FROM OLD.status
         OR (to_jsonb(NEW) - 'receiver_encrypted' - 'built_payload_encrypted' - 'void_event_encrypted' - 'receiver_name_masked' - 'receiver_tax_id_masked' - 'receiver_masked_at' - 'updated_at')
            IS DISTINCT FROM (to_jsonb(OLD) - 'receiver_encrypted' - 'built_payload_encrypted' - 'void_event_encrypted' - 'receiver_name_masked' - 'receiver_tax_id_masked' - 'receiver_masked_at' - 'updated_at') THEN
        RAISE EXCEPTION 'a re-seal changes only the sealed and masked columns' USING ERRCODE = 'integrity_constraint_violation';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.status = 'voided' THEN
      RAISE EXCEPTION 'a voided fiscal document does not change' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- An accepted row stays accepted only to carry the state of the invalidation of the document, and nothing else. The columns it may change
    -- are listed here, ONE LIST for both sides of the comparison (add a column of the invalidation to it, never to a second place):
    --   void_claim_key, void_claim_until          the claim of the invalidation in flight (D14b)
    --   void_rejected_at, void_rejection_warned_at  the moment the authority refused it and the moment the person was told (D14b)
    --   void_event_code, void_event_at            the generation code and the moment of the event, fixed at its first attempt (D14c)
    --   updated_at
    -- The whole row is compared, so a column that is added later is never forgotten (it is immutable until it is listed).
    IF NEW.status = 'accepted' THEN
      IF (to_jsonb(NEW) - 'void_claim_key' - 'void_claim_until' - 'void_rejected_at' - 'void_rejection_warned_at' - 'void_event_code' - 'void_event_at' - 'updated_at')
         IS DISTINCT FROM (to_jsonb(OLD) - 'void_claim_key' - 'void_claim_until' - 'void_rejected_at' - 'void_rejection_warned_at' - 'void_event_code' - 'void_event_at' - 'updated_at') THEN
        RAISE EXCEPTION 'an accepted fiscal document is immutable' USING ERRCODE = 'integrity_constraint_violation';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.status <> 'voided'
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
       OR NEW.store_id IS DISTINCT FROM OLD.store_id
       OR NEW.order_id IS DISTINCT FROM OLD.order_id
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.return_id IS DISTINCT FROM OLD.return_id
       OR NEW.parent_document_id IS DISTINCT FROM OLD.parent_document_id
       OR NEW.replaces_document_id IS DISTINCT FROM OLD.replaces_document_id
       OR NEW.shipment_id IS DISTINCT FROM OLD.shipment_id
       OR NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id
       OR NEW.sequence_number IS DISTINCT FROM OLD.sequence_number
       OR NEW.correlative IS DISTINCT FROM OLD.correlative
       OR NEW.correlative_scope_key IS DISTINCT FROM OLD.correlative_scope_key
       OR NEW.document_type IS DISTINCT FROM OLD.document_type
       OR NEW.provider_id IS DISTINCT FROM OLD.provider_id
       OR NEW.environment IS DISTINCT FROM OLD.environment
       OR NEW.external_number IS DISTINCT FROM OLD.external_number
       OR NEW.provider_data IS DISTINCT FROM OLD.provider_data
       OR NEW.issuer_snapshot IS DISTINCT FROM OLD.issuer_snapshot
       OR NEW.lines_snapshot IS DISTINCT FROM OLD.lines_snapshot
       OR NEW.receiver_encrypted IS DISTINCT FROM OLD.receiver_encrypted
       OR NEW.built_payload_encrypted IS DISTINCT FROM OLD.built_payload_encrypted
       OR NEW.receiver_name_masked IS DISTINCT FROM OLD.receiver_name_masked
       OR NEW.receiver_tax_id_masked IS DISTINCT FROM OLD.receiver_tax_id_masked
       OR NEW.receiver_masked_at IS DISTINCT FROM OLD.receiver_masked_at
       OR NEW.response IS DISTINCT FROM OLD.response
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.total_cents IS DISTINCT FROM OLD.total_cents
       OR NEW.tax_cents IS DISTINCT FROM OLD.tax_cents
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       OR NEW.submission IS DISTINCT FROM OLD.submission
       OR NEW.attempts IS DISTINCT FROM OLD.attempts
       OR NEW.contingency_id IS DISTINCT FROM OLD.contingency_id
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
      RAISE EXCEPTION 'an accepted fiscal document is immutable' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER TABLE fiscal_documents DROP CONSTRAINT IF EXISTS fiscal_documents_batch_id_fkey;
DROP INDEX IF EXISTS fiscal_documents_batch_id_idx;
ALTER TABLE fiscal_documents DROP COLUMN IF EXISTS batch_id;
DROP TRIGGER IF EXISTS trg_fiscal_contingency_batches_guard ON fiscal_contingency_batches;
DROP TABLE IF EXISTS fiscal_contingency_batches;
DROP FUNCTION IF EXISTS fiscal_contingency_batch_guard();
COMMIT;
