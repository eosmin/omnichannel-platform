-- No record is written between the backfill of the codes and the drop of the index that guaranteed them: an api replica that still runs the old code
-- and commits a record with a code in that window would leave a code with no row in the table of the codes (unprotected). The lock lasts until the
-- migration ends and blocks writes only (reads go on); the table is small and the migration short.
LOCK TABLE excluded_subject_purchases IN SHARE ROW EXCLUSIVE MODE;

-- The void of a record of a purchase from an excluded subject (D20b-3). The record is immutable (a trigger and revoked privileges), so a record
-- that was captured wrong is not changed: it is voided, and the right one is captured again with a new key. A void is final (one per record) and
-- append-only like the constancia of the annexes; the record stays, the annex 5 and the list read it as voided. The reason is of a closed list
-- (never free text, which could carry personal data), and the person who voided it is an id.
CREATE TABLE "excluded_subject_purchase_voids" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "purchase_id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "voided_by" TEXT NOT NULL,
    "voided_at" TIMESTAMP(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),

    CONSTRAINT "excluded_subject_purchase_voids_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_excluded_subject_purchase_voids_reason" CHECK (
      "reason" IN ('data_entry_error', 'supplier_correction', 'accountant_instruction', 'correction', 'operation_rescinded')
    )
);

-- One void per record: it is final
CREATE UNIQUE INDEX "excluded_subject_purchase_voids_organization_id_purchase_id_key"
    ON "excluded_subject_purchase_voids"("organization_id", "purchase_id");

ALTER TABLE "excluded_subject_purchase_voids" ADD CONSTRAINT "excluded_subject_purchase_voids_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "excluded_subject_purchase_voids" ADD CONSTRAINT "excluded_subject_purchase_voids_purchase_fkey"
    FOREIGN KEY ("organization_id", "purchase_id") REFERENCES "excluded_subject_purchases"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-only: the application roles read and add, never change, remove or empty it (the privileges), and nobody else either, the owner of the
-- table included (the triggers). The worker only reads it (the sweeps and the erasure of a seller see a voided record as any other). The
-- function is its own, so rolling back another migration never breaks these triggers.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE excluded_subject_purchase_voids FROM platform_app, platform_worker;
REVOKE INSERT ON TABLE excluded_subject_purchase_voids FROM platform_worker;

CREATE FUNCTION forbid_excluded_subject_purchase_void_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'EXCLUDED_SUBJECT_PURCHASE_VOID_IMMUTABLE: % of % is not allowed, the void of a record is append-only', TG_OP, TG_TABLE_NAME;
END $$;

CREATE TRIGGER trg_excluded_subject_purchase_voids_append_only BEFORE UPDATE OR DELETE ON excluded_subject_purchase_voids
  FOR EACH ROW EXECUTE FUNCTION forbid_excluded_subject_purchase_void_change();
CREATE TRIGGER trg_excluded_subject_purchase_voids_no_truncate BEFORE TRUNCATE ON excluded_subject_purchase_voids
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_excluded_subject_purchase_void_change();

-- The electronic document of a record is on ONE record of the organization (it would be declared twice), but a voided record gives its document up:
-- the right record is captured again with the same code. A partial unique index cannot see the table of the voids (and the record is immutable, so
-- it carries no mark), and a trigger that only checks cannot stop two inserts that run at the same time. So the uniqueness is a REAL constraint on a
-- table of its own, `excluded_subject_document_codes`: one row per code that a record that stands holds. A trigger adds the row when the record is
-- written and another removes it when the record is voided, so no way of writing (the service, a script, SQL) can skip them, and two concurrent
-- inserts of the same code cannot both commit (the second waits for the first and then fails with a unique violation).
CREATE TABLE "excluded_subject_document_codes" (
    "organization_id" TEXT NOT NULL,
    "generation_code" TEXT NOT NULL,
    "purchase_id" TEXT NOT NULL,

    CONSTRAINT "excluded_subject_document_codes_pkey" PRIMARY KEY ("organization_id", "generation_code")
);
CREATE UNIQUE INDEX "excluded_subject_document_codes_purchase_key" ON "excluded_subject_document_codes"("organization_id", "purchase_id");
ALTER TABLE "excluded_subject_document_codes" ADD CONSTRAINT "excluded_subject_document_codes_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "excluded_subject_document_codes" ADD CONSTRAINT "excluded_subject_document_codes_purchase_fkey"
    FOREIGN KEY ("organization_id", "purchase_id") REFERENCES "excluded_subject_purchases"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- What the records hold today (none is voided yet): the index that guaranteed it goes after
INSERT INTO excluded_subject_document_codes (organization_id, generation_code, purchase_id)
SELECT organization_id, generation_code, id FROM excluded_subject_purchases WHERE generation_code IS NOT NULL;
DROP INDEX IF EXISTS "excluded_subject_purchases_organization_id_generation_code_key";

-- Nobody writes this table but the two triggers below: they are SECURITY DEFINER (the owner of the table), so the application roles hold NO privilege
-- on it beyond reading. With a privilege to delete or insert, a statement of the application role (an injection, a script, another route) could
-- release a code without voiding its record, and the same electronic document would be declared twice, or hold codes that nobody owns. The pattern
-- of the guards of the fiscal tables: a pinned search_path that ends in pg_temp, no EXECUTE for PUBLIC (a trigger function cannot be called anyway),
-- the row written only from the NEW row of the trigger and every statement bounded by the organization of that row.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE excluded_subject_document_codes FROM platform_app, platform_worker;

CREATE FUNCTION hold_excluded_subject_document_code() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.excluded_subject_document_codes (organization_id, generation_code, purchase_id)
  VALUES (NEW.organization_id, NEW.generation_code, NEW.id);
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION hold_excluded_subject_document_code() FROM PUBLIC;

CREATE FUNCTION release_excluded_subject_document_code() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  DELETE FROM public.excluded_subject_document_codes
   WHERE organization_id = NEW.organization_id AND purchase_id = NEW.purchase_id;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION release_excluded_subject_document_code() FROM PUBLIC;

CREATE TRIGGER trg_excluded_subject_purchases_hold_code AFTER INSERT ON excluded_subject_purchases
  FOR EACH ROW WHEN (NEW.generation_code IS NOT NULL) EXECUTE FUNCTION hold_excluded_subject_document_code();
CREATE TRIGGER trg_excluded_subject_purchase_voids_release_code AFTER INSERT ON excluded_subject_purchase_voids
  FOR EACH ROW EXECUTE FUNCTION release_excluded_subject_document_code();

SELECT rls_apply_policy('excluded_subject_document_codes', 'organization');
SELECT rls_apply_policy('excluded_subject_purchase_voids', 'organization');
