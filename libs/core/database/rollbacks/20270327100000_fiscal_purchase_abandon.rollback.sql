-- Rolls back 20270327100000_fiscal_purchase_abandon: the status `abandoned`, its writer, its door, its evidence table and its guard branch go; the
-- guard, the two indexes, the scope trigger and the trigger of the void go back to the bodies they had.
-- WHAT IS LOST: nothing, because it REFUSES to run while a document is `abandoned` or a row of the evidence exists: they are the record of a decision
-- of a person about a legal document, and without the status the document would count as a live invoice again (and the two unique indexes could
-- fail). A person who really means to drop them moves the evidence out and decides about each document first (a decision, not a script).
-- Safe to run twice (a second run finds the work done).
-- ORDER: roll the code back before this script (the code writes the status).
BEGIN;
DO $guard$
DECLARE
  held boolean;
BEGIN
  IF to_regclass('public.fiscal_document_abandonments') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.fiscal_documents IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'LOCK TABLE public.fiscal_document_abandonments IN ACCESS EXCLUSIVE MODE';
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.fiscal_document_abandonments) OR EXISTS (SELECT 1 FROM public.fiscal_documents WHERE status = ''abandoned'')' INTO held;
    IF held THEN
      RAISE EXCEPTION 'a fiscal document was abandoned (or its evidence exists): it is legal evidence and is not dropped by a rollback';
    END IF;
  END IF;
END
$guard$;
ALTER TABLE "fiscal_documents" DROP CONSTRAINT IF EXISTS chk_fiscal_documents_abandoned_purchase;
ALTER TABLE "fiscal_documents" DROP CONSTRAINT IF EXISTS chk_fiscal_documents_status;
ALTER TABLE "fiscal_documents" ADD CONSTRAINT chk_fiscal_documents_status CHECK (status IN ('draft', 'queued', 'submitted', 'accepted', 'rejected', 'voided'));
-- The guard of 20270223100000
CREATE OR REPLACE FUNCTION fiscal_document_guard() RETURNS trigger
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a fiscal document is never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- The purchase a document was made for never changes, in any state (a decided one is also held by the comparisons below)
  IF NEW.purchase_id IS DISTINCT FROM OLD.purchase_id THEN
    RAISE EXCEPTION 'the purchase of a fiscal document does not change' USING ERRCODE = 'integrity_constraint_violation';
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
       OR NEW.purchase_id IS DISTINCT FROM OLD.purchase_id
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
       OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
      RAISE EXCEPTION 'an accepted fiscal document is immutable' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_fiscal_documents_not_born_abandoned ON fiscal_documents;
DROP FUNCTION IF EXISTS forbid_fiscal_document_born_abandoned();
DROP FUNCTION IF EXISTS fiscal_abandon_purchase_document(text, text, text, bigint, text);
DROP FUNCTION IF EXISTS fiscal_abandon_door_open();
DROP TABLE IF EXISTS "fiscal_document_abandonments";
DROP FUNCTION IF EXISTS forbid_fiscal_document_abandonment_change();
DROP INDEX IF EXISTS "uq_fiscal_documents_replaces";
CREATE UNIQUE INDEX "uq_fiscal_documents_replaces" ON "fiscal_documents"("replaces_document_id") WHERE replaces_document_id IS NOT NULL;
DROP INDEX IF EXISTS "uq_fiscal_documents_live_purchase_replacement";
DROP INDEX IF EXISTS "uq_fiscal_documents_live_purchase";
CREATE UNIQUE INDEX "uq_fiscal_documents_live_purchase" ON "fiscal_documents"("organization_id", "purchase_id")
  WHERE kind = 'purchase' AND status <> 'voided' AND replaces_document_id IS NULL;
CREATE UNIQUE INDEX "uq_fiscal_documents_live_purchase_replacement" ON "fiscal_documents"("organization_id", "purchase_id")
  WHERE kind = 'purchase' AND status <> 'voided' AND replaces_document_id IS NOT NULL;
-- The trigger of the void of 20270301100000
CREATE OR REPLACE FUNCTION guard_excluded_subject_void_live_invoice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id || ':excluded_subject_purchase:' || NEW.purchase_id, 0));
  IF EXISTS (
    SELECT 1 FROM public.fiscal_documents
     WHERE organization_id = NEW.organization_id AND kind = 'purchase' AND purchase_id = NEW.purchase_id AND status <> 'voided'
  ) THEN
    RAISE EXCEPTION 'EXCLUDED_SUBJECT_VOID_LIVE_INVOICE: the record has an invoice that is not voided, the invoice is voided first'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
-- The scope trigger of 20270310100000
CREATE OR REPLACE FUNCTION check_fiscal_document_scope() RETURNS trigger
SET search_path = public, pg_temp AS $$
BEGIN
  -- The invoice of an excluded subject is made for a record of the purchases of the organization, in a store of the organization (no order,
  -- no return, no guide, no original: the CHECKs of the table say so)
  IF NEW.kind = 'purchase' THEN
    IF NOT EXISTS (SELECT 1 FROM stores s WHERE s.id = NEW.store_id AND s.organization_id = NEW.organization_id) THEN
      RAISE EXCEPTION 'the store of a fiscal document belongs to its organization' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.return_id IS NOT NULL OR NEW.shipment_id IS NOT NULL OR NEW.parent_document_id IS NOT NULL THEN
      RAISE EXCEPTION 'the invoice of an excluded subject names no order, return, guide or original' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- A substitute (made BEFORE the invoice it replaces is invalidated, or after) replaces an accepted or voided invoice of the SAME record
    IF NEW.replaces_document_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM fiscal_documents p
      WHERE p.id = NEW.replaces_document_id AND p.organization_id = NEW.organization_id AND p.kind = 'purchase'
        AND p.purchase_id = NEW.purchase_id AND p.status IN ('accepted', 'voided')
    ) THEN
      RAISE EXCEPTION 'a substitute replaces an accepted or voided invoice of the same purchase' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- An invoice that replaces nothing is not made beside a live substitute of the same record (the two indexes would let it in once the
    -- original is voided); the record is invoiced again only when no substitute is alive
    IF TG_OP = 'INSERT' AND NEW.replaces_document_id IS NULL AND EXISTS (
      SELECT 1 FROM fiscal_documents s
      WHERE s.organization_id = NEW.organization_id AND s.kind = 'purchase' AND s.purchase_id = NEW.purchase_id
        AND s.replaces_document_id IS NOT NULL AND s.status <> 'voided' AND s.id <> NEW.id
    ) THEN
      RAISE EXCEPTION 'an invoice that replaces nothing is not made while a substitute of the same purchase is alive' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM orders o JOIN stores s ON s.id = o.store_id
    WHERE o.id = NEW.order_id AND s.id = NEW.store_id AND s.organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'the order of a fiscal document belongs to its store and its organization' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.return_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM order_returns r WHERE r.id = NEW.return_id AND r.order_id = NEW.order_id AND r.store_id = NEW.store_id
  ) THEN
    RAISE EXCEPTION 'the return of a credit note belongs to the order and the store of the document' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.shipment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM shipments h WHERE h.id = NEW.shipment_id AND h.order_id = NEW.order_id AND h.store_id = NEW.store_id
  ) THEN
    RAISE EXCEPTION 'the guide of a remission note belongs to the order and the store of the document' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.parent_document_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM fiscal_documents p
    WHERE p.id = NEW.parent_document_id AND p.organization_id = NEW.organization_id AND p.order_id = NEW.order_id AND p.kind = 'sale'
  ) THEN
    RAISE EXCEPTION 'the original of a credit note is a sale document of the same order' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.replaces_document_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM fiscal_documents p
    WHERE p.id = NEW.replaces_document_id AND p.organization_id = NEW.organization_id AND p.order_id = NEW.order_id
      AND p.kind = 'sale' AND p.status IN ('accepted', 'voided')
  ) THEN
    RAISE EXCEPTION 'a fiscal document replaces an accepted or voided sale document of the same order' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- A sale document that replaces nothing is the first one of its order: once the order has a sale document, voided or not, the next one is a
  -- replacement (the index above no longer sees an original once its replacement stands)
  IF TG_OP = 'INSERT' AND NEW.kind = 'sale' AND NEW.replaces_document_id IS NULL AND EXISTS (
    SELECT 1 FROM fiscal_documents s
    WHERE s.organization_id = NEW.organization_id AND s.order_id = NEW.order_id AND s.kind = 'sale' AND s.id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'the sale document of an order that has one is replaced, not made again' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
COMMIT;
