-- A record of a purchase from an excluded subject that has an invoice (14) that is not voided is never voided, and a voided record never gets an
-- invoice (D20b-3, database side). Until now only the services held it: an application role with direct SQL could insert a void and release the
-- electronic document code of a record whose invoice was still alive, and the same document would be declared twice.
--
-- Both directions are decided here, in two triggers that take the SAME advisory lock as the services (FiscalAnnexLocks.excludedSubjectPurchase:
-- `<organization>:excluded_subject_purchase:<record>` hashed with hashtextextended(key, 0)), so a void and an invoice of the same record take turns
-- in the database whatever way they are written. The lock is re-entrant inside one transaction, so the services (which take it first) are not
-- slowed or deadlocked: the order stays constancy -> record -> document and the triggers only re-take the record one.
-- Both are SECURITY DEFINER (the owner reads the two tables across the stores; the invoker sees only the stores of its context), with a pinned
-- search_path that ends in pg_temp and no EXECUTE for PUBLIC. They write nothing.

CREATE FUNCTION guard_excluded_subject_void_live_invoice() RETURNS trigger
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
REVOKE EXECUTE ON FUNCTION guard_excluded_subject_void_live_invoice() FROM PUBLIC;

CREATE FUNCTION guard_excluded_subject_invoice_of_voided_record() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id || ':excluded_subject_purchase:' || NEW.purchase_id, 0));
  IF EXISTS (
    SELECT 1 FROM public.excluded_subject_purchase_voids
     WHERE organization_id = NEW.organization_id AND purchase_id = NEW.purchase_id
  ) THEN
    RAISE EXCEPTION 'EXCLUDED_SUBJECT_INVOICE_OF_VOIDED_RECORD: the record was voided, no invoice is made from it'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION guard_excluded_subject_invoice_of_voided_record() FROM PUBLIC;

CREATE TRIGGER trg_excluded_subject_purchase_voids_no_live_invoice BEFORE INSERT ON excluded_subject_purchase_voids
  FOR EACH ROW EXECUTE FUNCTION guard_excluded_subject_void_live_invoice();
-- Only the invoices of a record: the invoices of the sales are not touched (no lock, no read)
CREATE TRIGGER trg_fiscal_documents_no_invoice_of_voided_record BEFORE INSERT ON fiscal_documents
  FOR EACH ROW WHEN (NEW.kind = 'purchase') EXECUTE FUNCTION guard_excluded_subject_invoice_of_voided_record();
