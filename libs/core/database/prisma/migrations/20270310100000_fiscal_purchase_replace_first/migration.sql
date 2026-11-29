-- Step 4B.7c (D20c, the invoice of an excluded subject, type 14): the substitute made BEFORE the invalidation. The invalidation of a 14 for an
-- error or another reason (types 1 and 3 of CAT-024) is accepted only when the document that replaces it already has its seal of reception
-- (Manual Funcional p.16), so for a while the record has TWO live invoices, as a sale has (migration 20270115100000).
--  * `replaces_document_id` may now name a purchase invoice (it named only a sale document).
--  * At most one live ORIGINAL invoice per record and at most one live SUBSTITUTE (a document that carries `replaces_document_id`); a third one,
--    or a substitute of the substitute, meets the second index; `uq_fiscal_documents_replaces` already says a document is replaced once.
--  * The scope trigger (`check_fiscal_document_scope`) is the one of 20270223100000 with a branch that checks the replaced invoice: accepted or
--    voided, of the same record and organization.
-- Nothing is written by this migration. Rollback: rollbacks/20270310100000_fiscal_purchase_replace_first.rollback.sql (refuses to run while a
-- substitute exists).

ALTER TABLE "fiscal_documents" DROP CONSTRAINT IF EXISTS chk_fiscal_documents_replaces_only_sale;
ALTER TABLE "fiscal_documents" ADD CONSTRAINT chk_fiscal_documents_replaces_only_sale CHECK (replaces_document_id IS NULL OR kind IN ('sale', 'purchase'));

DROP INDEX IF EXISTS "uq_fiscal_documents_live_purchase";
CREATE UNIQUE INDEX "uq_fiscal_documents_live_purchase" ON "fiscal_documents"("organization_id", "purchase_id")
  WHERE kind = 'purchase' AND status <> 'voided' AND replaces_document_id IS NULL;
CREATE UNIQUE INDEX "uq_fiscal_documents_live_purchase_replacement" ON "fiscal_documents"("organization_id", "purchase_id")
  WHERE kind = 'purchase' AND status <> 'voided' AND replaces_document_id IS NOT NULL;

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
