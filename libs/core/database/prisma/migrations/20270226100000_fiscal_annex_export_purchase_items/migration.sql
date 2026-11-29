-- What an exported annex 5 (purchases from excluded subjects) held (D20b-3). The header of the constancia (fiscal_annex_exports) is the one of
-- the annex of purchases: it names the annex, the month, the count and the digests. Its items cannot be the ones of that annex (they point to a
-- purchase receipt), so the records of the purchases from excluded subjects have their own: for each record of the month, the digest of what
-- decided its place in the file (the record and the state of its invoice 14) and the invoice it was read with. Only ids, states and digests:
-- never a seller, a tax id or a figure.
CREATE TABLE "fiscal_annex_export_purchase_items" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "export_id" TEXT NOT NULL,
    "purchase_id" TEXT NOT NULL,
    "source_sha256" TEXT NOT NULL,
    "invoice_state" TEXT NOT NULL,
    "invoice_document_id" TEXT,
    "included" BOOLEAN NOT NULL,

    CONSTRAINT "fiscal_annex_export_purchase_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_fiscal_annex_export_purchase_items_digest" CHECK ("source_sha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "chk_fiscal_annex_export_purchase_items_state" CHECK (
      ("invoice_state" = 'none' AND "invoice_document_id" IS NULL)
      OR ("invoice_state" IN ('pending', 'accepted') AND "invoice_document_id" IS NOT NULL)
    )
);

-- A record is once in an export; the records an export held are what a later change to the record or to its invoice is checked against
CREATE UNIQUE INDEX "fiscal_annex_export_purchase_items_organization_id_export_id_purchase_id_key"
    ON "fiscal_annex_export_purchase_items"("organization_id", "export_id", "purchase_id");
CREATE INDEX "fiscal_annex_export_purchase_items_organization_id_purchase_id_idx"
    ON "fiscal_annex_export_purchase_items"("organization_id", "purchase_id");

ALTER TABLE "fiscal_annex_export_purchase_items" ADD CONSTRAINT "fiscal_annex_export_purchase_items_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fiscal_annex_export_purchase_items" ADD CONSTRAINT "fiscal_annex_export_purchase_items_export_fkey"
    FOREIGN KEY ("organization_id", "export_id") REFERENCES "fiscal_annex_exports"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fiscal_annex_export_purchase_items" ADD CONSTRAINT "fiscal_annex_export_purchase_items_purchase_fkey"
    FOREIGN KEY ("organization_id", "purchase_id") REFERENCES "excluded_subject_purchases"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-only like the rest of the constancia: the application roles read and add, never change, remove or empty it (the privileges), and nobody
-- else either, the owner of the table included (the triggers). The worker only reads it: nothing it runs exports an annex. The function is its
-- own (not the one of the annex of purchases), so rolling either migration back never breaks the triggers of the other (the tables name each
-- other: this one is rolled back first, as its rollback says).
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE fiscal_annex_export_purchase_items FROM platform_app, platform_worker;
REVOKE INSERT ON TABLE fiscal_annex_export_purchase_items FROM platform_worker;

CREATE FUNCTION forbid_fiscal_annex_export_purchase_item_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'FISCAL_ANNEX_EXPORT_IMMUTABLE: % of % is not allowed, the constancia of an export is append-only', TG_OP, TG_TABLE_NAME;
END $$;

CREATE TRIGGER trg_fiscal_annex_export_purchase_items_append_only BEFORE UPDATE OR DELETE ON fiscal_annex_export_purchase_items
  FOR EACH ROW EXECUTE FUNCTION forbid_fiscal_annex_export_purchase_item_change();
CREATE TRIGGER trg_fiscal_annex_export_purchase_items_no_truncate BEFORE TRUNCATE ON fiscal_annex_export_purchase_items
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_fiscal_annex_export_purchase_item_change();

SELECT rls_apply_policy('fiscal_annex_export_purchase_items', 'organization');
