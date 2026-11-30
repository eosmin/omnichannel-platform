-- Step 4B.7c (D16-B): the way out of an invoice of an excluded subject (14) that the authority refused for good. Until now a REJECTED invoice counted
-- as "alive" (`status <> 'voided'`) in the void of the record, in both unique indexes, in the scope trigger and in the two triggers of
-- 20270301100000, so the record could be neither voided nor invoiced again.
--  * New terminal status `abandoned` (purchase documents only, only from `rejected`). It is NOT alive: it frees the record. It is not accepted
--    either, so no entry and no annex line comes from it. Nothing of the document or of the seller is erased (the row, its sealed receiver and
--    the history below stay; the re-seal of a key rotation still reaches it).
--  * It is written by ONE function, `fiscal_abandon_purchase_document` (SECURITY DEFINER, platform_app only), that opens a door of the guard that
--    lasts that statement, checks the refusal is old enough (the window is passed in: the database does not know a law) and writes the evidence
--    row in the same transaction. `decided_by` is the person of the context, never an argument.
--  * `fiscal_document_abandonments`: append-only evidence (who, when, what the authority answered). The applications hold no write on it.
-- Rollback: rollbacks/20270327100000_fiscal_purchase_abandon.rollback.sql (REFUSES while an abandoned document or an evidence row exists).

ALTER TABLE "fiscal_documents" DROP CONSTRAINT IF EXISTS chk_fiscal_documents_status;
ALTER TABLE "fiscal_documents" ADD CONSTRAINT chk_fiscal_documents_status
  CHECK (status IN ('draft', 'queued', 'submitted', 'accepted', 'rejected', 'voided', 'abandoned'));
ALTER TABLE "fiscal_documents" ADD CONSTRAINT chk_fiscal_documents_abandoned_purchase CHECK (status <> 'abandoned' OR kind = 'purchase');

CREATE TABLE "fiscal_document_abandonments" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "document_id" TEXT NOT NULL,
    "purchase_id" TEXT NOT NULL,
    "consult_state" TEXT NOT NULL,
    "rejected_at" TIMESTAMP(3) NOT NULL,
    "evidence_digest" TEXT,
    "decided_by" TEXT NOT NULL,
    "decided_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fiscal_document_abandonments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fiscal_document_abandonments_document_fkey" FOREIGN KEY ("document_id") REFERENCES "fiscal_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "chk_fiscal_document_abandonments_state" CHECK (consult_state IN ('rejected', 'not_found')),
    CONSTRAINT "chk_fiscal_document_abandonments_digest" CHECK (evidence_digest IS NULL OR evidence_digest ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX "uq_fiscal_document_abandonments_document" ON "fiscal_document_abandonments"("document_id");
CREATE INDEX "fiscal_document_abandonments_purchase_idx" ON "fiscal_document_abandonments"("organization_id", "purchase_id");

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE fiscal_document_abandonments FROM platform_app, platform_worker;

CREATE FUNCTION forbid_fiscal_document_abandonment_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'FISCAL_ABANDONMENT_IMMUTABLE: % of % is not allowed, the evidence of an abandonment is append-only', TG_OP, TG_TABLE_NAME;
END $$;
CREATE TRIGGER trg_fiscal_document_abandonments_append_only BEFORE UPDATE OR DELETE ON fiscal_document_abandonments
  FOR EACH ROW EXECUTE FUNCTION forbid_fiscal_document_abandonment_change();
CREATE TRIGGER trg_fiscal_document_abandonments_no_truncate BEFORE TRUNCATE ON fiscal_document_abandonments
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_fiscal_document_abandonment_change();

SELECT rls_apply_policy('fiscal_document_abandonments', 'organization');

-- Is the door of the abandonment open for this statement? The setting is on AND the statement runs as the owner of the function that turns it on
-- (a role that sets the name by hand still runs as itself). Not a SECURITY DEFINER: it only reads the setting and the catalog.
CREATE FUNCTION fiscal_abandon_door_open() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce(
      pg_catalog.current_setting('app.fiscal_abandon', true) = 'on'
        AND current_user = (
          SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
          WHERE p.oid = pg_catalog.to_regprocedure('public.fiscal_abandon_purchase_document(text, text, text, bigint, text)')
        ),
      false)
  $$;

-- The guard of 20270223100000 with two changes: (1) a REJECTED purchase document becomes ABANDONED only through the door, changing nothing but
-- its status; (2) `abandoned` is a decided status: no claim token, only the re-seal door reaches it, and it never changes otherwise.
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
  -- Giving a refused invoice up: only the door lets a document reach `abandoned`, only from `rejected`, only a purchase document that holds no
  -- claim, and the whole row is compared so that nothing else moves with it (a column added later is never forgotten)
  IF NEW.status = 'abandoned' AND OLD.status IS DISTINCT FROM 'abandoned' THEN
    IF fiscal_abandon_door_open() IS NOT TRUE
       OR OLD.status <> 'rejected'
       OR OLD.kind <> 'purchase'
       OR OLD.claim_token IS NOT NULL
       OR (to_jsonb(NEW) - 'status' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'updated_at') THEN
      RAISE EXCEPTION 'a fiscal document is abandoned only by the function that does it, from a refused purchase invoice, and changes nothing else'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status IN ('accepted', 'voided', 'abandoned') AND NEW.claim_token IS NOT NULL THEN
    RAISE EXCEPTION 'a decided fiscal document holds no claim token' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status IN ('accepted', 'voided', 'abandoned') THEN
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
    IF OLD.status = 'abandoned' THEN
      RAISE EXCEPTION 'an abandoned fiscal document does not change' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- An accepted row stays accepted only to carry the state of the invalidation of the document, and nothing else (ONE LIST for both sides)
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

-- A document is never MADE abandoned: the status is reached only by the move of a refused row, through the door above (the guard fires on UPDATE)
CREATE FUNCTION forbid_fiscal_document_born_abandoned() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'a fiscal document is not made abandoned: it is given up from a refused one' USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER trg_fiscal_documents_not_born_abandoned BEFORE INSERT ON fiscal_documents
  FOR EACH ROW WHEN (NEW.status = 'abandoned') EXECUTE FUNCTION forbid_fiscal_document_born_abandoned();

-- The only writer. p_window_seconds is the time a refusal can still be corrected and sent again (the caller passes the rule of its provider; the
-- database refuses a window under its minimum and an abandonment before the window ends). p_consult_state is what the authority answered when asked now.
CREATE FUNCTION fiscal_abandon_purchase_document(
  p_organization_id text, p_id text, p_consult_state text, p_window_seconds bigint, p_evidence_digest text
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    person text := public.app_user_id();
    doc record;
    changed integer;
    decided timestamp := now() AT TIME ZONE 'UTC';
    -- The least a refusal waits before it is given up: 24 hours. A compromised application role cannot pass a shorter window. A provider whose
    -- window is shorter changes THIS constant in a new migration with its rollback, never the argument.
    minimum_wait constant bigint := 86400;
  BEGIN
    IF p_organization_id IS NULL OR NOT (p_organization_id = ANY (public.app_organization_ids())) THEN
      RAISE EXCEPTION 'the organization is not in the context of the caller' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF person IS NULL THEN
      RAISE EXCEPTION 'an abandonment needs the person of the context' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_consult_state IS NULL OR p_consult_state NOT IN ('rejected', 'not_found') THEN
      RAISE EXCEPTION 'an abandonment needs the refusal or the absence the authority answered' USING ERRCODE = 'check_violation';
    END IF;
    IF p_window_seconds IS NULL OR p_window_seconds < minimum_wait THEN
      RAISE EXCEPTION 'FISCAL_ABANDON_WINDOW_TOO_SHORT: an abandonment waits at least the minimum before it is given up' USING ERRCODE = 'check_violation';
    END IF;
    SELECT d.id, d.purchase_id, d.rejected_at INTO doc
      FROM public.fiscal_documents d
     WHERE d.id = p_id AND d.organization_id = p_organization_id AND d.kind = 'purchase' AND d.status = 'rejected'
       AND d.claim_token IS NULL AND d.contingency_id IS NULL AND d.rejected_at IS NOT NULL
       AND d.rejected_at <= (now() AT TIME ZONE 'UTC') - pg_catalog.make_interval(secs => p_window_seconds)
     FOR UPDATE;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
    PERFORM pg_catalog.set_config('app.fiscal_abandon', 'on', true);
    UPDATE public.fiscal_documents SET status = 'abandoned', updated_at = now() AT TIME ZONE 'UTC' WHERE id = doc.id AND status = 'rejected';
    GET DIAGNOSTICS changed = ROW_COUNT;
    PERFORM pg_catalog.set_config('app.fiscal_abandon', 'off', true);
    IF changed = 1 THEN
      INSERT INTO public.fiscal_document_abandonments (id, organization_id, document_id, purchase_id, consult_state, rejected_at, evidence_digest, decided_by, decided_at)
      VALUES (gen_random_uuid()::text, p_organization_id, doc.id, doc.purchase_id, p_consult_state, doc.rejected_at, p_evidence_digest, person, decided);
    END IF;
    RETURN changed = 1;
  END
  $$;
REVOKE EXECUTE ON FUNCTION fiscal_abandon_purchase_document(text, text, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fiscal_abandon_purchase_document(text, text, text, bigint, text) TO platform_app;

-- A document is replaced once (20261223100000): a substitute that a person gave up replaces nothing, so it must not keep the original from being
-- replaced by another one (the original is accepted and still has to be corrected)
DROP INDEX IF EXISTS "uq_fiscal_documents_replaces";
CREATE UNIQUE INDEX "uq_fiscal_documents_replaces" ON "fiscal_documents"("replaces_document_id")
  WHERE replaces_document_id IS NOT NULL AND status <> 'abandoned';
-- (made before the two below: Postgres checks the unique indexes of a table in the order they were made, and the first to refuse names itself)

-- `abandoned` is not alive: both indexes leave it out (the record is invoiced again, or voided)
DROP INDEX IF EXISTS "uq_fiscal_documents_live_purchase_replacement";
DROP INDEX IF EXISTS "uq_fiscal_documents_live_purchase";
CREATE UNIQUE INDEX "uq_fiscal_documents_live_purchase" ON "fiscal_documents"("organization_id", "purchase_id")
  WHERE kind = 'purchase' AND status NOT IN ('voided', 'abandoned') AND replaces_document_id IS NULL;
CREATE UNIQUE INDEX "uq_fiscal_documents_live_purchase_replacement" ON "fiscal_documents"("organization_id", "purchase_id")
  WHERE kind = 'purchase' AND status NOT IN ('voided', 'abandoned') AND replaces_document_id IS NOT NULL;

-- The two triggers of 20270301100000 that read "alive": same bodies, `abandoned` left out
CREATE OR REPLACE FUNCTION guard_excluded_subject_void_live_invoice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id || ':excluded_subject_purchase:' || NEW.purchase_id, 0));
  IF EXISTS (
    SELECT 1 FROM public.fiscal_documents
     WHERE organization_id = NEW.organization_id AND kind = 'purchase' AND purchase_id = NEW.purchase_id AND status NOT IN ('voided', 'abandoned')
  ) THEN
    RAISE EXCEPTION 'EXCLUDED_SUBJECT_VOID_LIVE_INVOICE: the record has an invoice that is not voided, the invoice is voided first'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- The scope trigger of 20270310100000: the only change is the substitute that is alive (`abandoned` is not)
CREATE OR REPLACE FUNCTION check_fiscal_document_scope() RETURNS trigger
SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.kind = 'purchase' THEN
    IF NOT EXISTS (SELECT 1 FROM stores s WHERE s.id = NEW.store_id AND s.organization_id = NEW.organization_id) THEN
      RAISE EXCEPTION 'the store of a fiscal document belongs to its organization' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.return_id IS NOT NULL OR NEW.shipment_id IS NOT NULL OR NEW.parent_document_id IS NOT NULL THEN
      RAISE EXCEPTION 'the invoice of an excluded subject names no order, return, guide or original' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.replaces_document_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM fiscal_documents p
      WHERE p.id = NEW.replaces_document_id AND p.organization_id = NEW.organization_id AND p.kind = 'purchase'
        AND p.purchase_id = NEW.purchase_id AND p.status IN ('accepted', 'voided')
    ) THEN
      RAISE EXCEPTION 'a substitute replaces an accepted or voided invoice of the same purchase' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF TG_OP = 'INSERT' AND NEW.replaces_document_id IS NULL AND EXISTS (
      SELECT 1 FROM fiscal_documents s
      WHERE s.organization_id = NEW.organization_id AND s.kind = 'purchase' AND s.purchase_id = NEW.purchase_id
        AND s.replaces_document_id IS NOT NULL AND s.status NOT IN ('voided', 'abandoned') AND s.id <> NEW.id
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
  IF TG_OP = 'INSERT' AND NEW.kind = 'sale' AND NEW.replaces_document_id IS NULL AND EXISTS (
    SELECT 1 FROM fiscal_documents s
    WHERE s.organization_id = NEW.organization_id AND s.order_id = NEW.order_id AND s.kind = 'sale' AND s.id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'the sale document of an order that has one is replaced, not made again' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
