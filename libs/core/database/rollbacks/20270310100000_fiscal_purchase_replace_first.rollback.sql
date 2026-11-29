-- Rolls back 20270310100000_fiscal_purchase_replace_first: a purchase invoice may no longer name the one it replaces, the live-invoice index of a
-- record is the one of 20270223100000 again and the scope trigger has the form of that migration.
-- WHAT IS LOST: nothing, because it REFUSES to run while a substitute invoice (a purchase document that names the one it replaces) exists: a fiscal
-- document is legal evidence and is never deleted, and two invoices of one record could not live under the old index. Take them out of the books
-- with the accountant first (a decision, not a script). Safe to run twice (a second run finds the work done).
-- ORDER: roll the code back before this script (the code writes the column).
BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM fiscal_documents WHERE kind = 'purchase' AND replaces_document_id IS NOT NULL) THEN
    RAISE EXCEPTION 'fiscal_documents holds a substitute invoice of an excluded subject: it is legal evidence and is not dropped by a rollback' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
END $$;
DROP INDEX IF EXISTS "uq_fiscal_documents_live_purchase_replacement";
DROP INDEX IF EXISTS "uq_fiscal_documents_live_purchase";
CREATE UNIQUE INDEX "uq_fiscal_documents_live_purchase" ON "fiscal_documents"("organization_id", "purchase_id")
  WHERE kind = 'purchase' AND status <> 'voided';
ALTER TABLE "fiscal_documents" DROP CONSTRAINT IF EXISTS chk_fiscal_documents_replaces_only_sale;
ALTER TABLE "fiscal_documents" ADD CONSTRAINT chk_fiscal_documents_replaces_only_sale CHECK (replaces_document_id IS NULL OR kind = 'sale');
CREATE OR REPLACE FUNCTION check_fiscal_document_scope() RETURNS trigger
SET search_path = public, pg_temp AS $$
BEGIN
  -- The invoice of an excluded subject is made for a record of the purchases of the organization, in a store of the organization (no order,
  -- no return, no guide, no original: the CHECKs of the table say so)
  IF NEW.kind = 'purchase' THEN
    IF NOT EXISTS (SELECT 1 FROM stores s WHERE s.id = NEW.store_id AND s.organization_id = NEW.organization_id) THEN
      RAISE EXCEPTION 'the store of a fiscal document belongs to its organization' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.return_id IS NOT NULL OR NEW.shipment_id IS NOT NULL OR NEW.parent_document_id IS NOT NULL OR NEW.replaces_document_id IS NOT NULL THEN
      RAISE EXCEPTION 'the invoice of an excluded subject names no order, return, guide or document' USING ERRCODE = 'integrity_constraint_violation';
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
