-- The blind index of the seller of a purchase from an excluded subject (Step 7.2): a keyed hash of the seller's identity document, so that a
-- request for the data of a person who is neither a customer nor a user can find their purchases without opening every sealed seller of the
-- organization. The value is `<id of the key>:<hex of an HMAC-SHA256>` (the key is SELLER_INDEX_KEY, its own; the id is derived from it, so a
-- value says which key made it and a rotation is told by a count, never by opening a seal). NULL means "not made yet": the rows that exist
-- before this migration, which the nightly sweep of the worker fills (and makes again after a rotation of the key).
-- The table is immutable. The guard keeps being immutable, and lets through, with the door of the re-seal open (the setting AND the owner of the
-- re-seal functions), exactly one of two changes of one row, never both: the sealed seller (the re-seal of a rotation of the credentials key,
-- as before) or this hash (`fiscal_index_excluded_subject`, compare-and-swap on the hash it replaces). Every other column is compared as before.
-- Rollback: rollbacks/20270225100000_excluded_subject_seller_index.rollback.sql
ALTER TABLE "excluded_subject_purchases" ADD COLUMN "seller_document_hash" TEXT;
ALTER TABLE "excluded_subject_purchases" ADD CONSTRAINT "chk_excluded_subject_purchases_seller_hash"
  CHECK (seller_document_hash IS NULL OR seller_document_hash ~ '^s[0-9a-f]{8}:[0-9a-f]{64}$');
-- A request finds the rows of one seller of one organization by the hash; the sweep counts and pages what is missing or old
CREATE INDEX "excluded_subject_purchases_org_seller_hash_idx"
    ON "excluded_subject_purchases"("organization_id", "seller_document_hash");

CREATE OR REPLACE FUNCTION guard_excluded_subject_purchase() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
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
         -- The seal and the hash never change in one statement: a re-seal that also moved the hash would turn the index into a place to hide a change
         AND (NEW.seller_encrypted IS NOT DISTINCT FROM OLD.seller_encrypted
              OR NEW.seller_document_hash IS NOT DISTINCT FROM OLD.seller_document_hash) THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'EXCLUDED_SUBJECT_IMMUTABLE: a purchase from an excluded subject is never changed or deleted';
END $$;

-- The index of one purchase, in one statement that the guard recognises (the same door as `fiscal_reseal_excluded_subject`). The caller (the worker)
-- opened the sealed seller, made the hash with the current key and passes the one it read (NULL or another key's): the swap is compare-and-swap,
-- so a row that changed meanwhile is left alone and the call says so. The function cannot tell that the hash belongs to the seller (it never opens
-- the seal): the worker is the one that holds the key, and the shape is checked here.
CREATE FUNCTION fiscal_index_excluded_subject(p_organization_id text, p_id text, p_old_hash text, p_new_hash text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    changed integer;
  BEGIN
    IF p_organization_id IS NULL OR NOT (p_organization_id = ANY (public.app_organization_ids())) THEN
      RAISE EXCEPTION 'the organization is not in the context of the caller' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_new_hash IS NULL OR p_new_hash !~ '^s[0-9a-f]{8}:[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'an index needs the hash of a seller' USING ERRCODE = 'check_violation';
    END IF;
    PERFORM pg_catalog.set_config('app.fiscal_reseal', 'on', true);
    UPDATE public.excluded_subject_purchases
       SET seller_document_hash = p_new_hash
     WHERE id = p_id AND organization_id = p_organization_id AND seller_document_hash IS NOT DISTINCT FROM p_old_hash;
    GET DIAGNOSTICS changed = ROW_COUNT;
    PERFORM pg_catalog.set_config('app.fiscal_reseal', 'off', true);
    RETURN changed = 1;
  END
  $$;
REVOKE EXECUTE ON FUNCTION fiscal_index_excluded_subject(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fiscal_index_excluded_subject(text, text, text, text) TO platform_worker;
