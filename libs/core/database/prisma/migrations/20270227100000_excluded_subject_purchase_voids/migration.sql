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
      "reason" IN ('data_entry_error', 'supplier_correction', 'accountant_instruction', 'correction')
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
-- the right record is captured again with the same code. A partial unique index cannot see the table of the voids, so the uniqueness is a
-- trigger on insert (the service takes a named lock on the code first, so two captures do not both pass) and the index of 20270215100000 goes.
DROP INDEX IF EXISTS "excluded_subject_purchases_organization_id_generation_code_key";

CREATE FUNCTION check_excluded_subject_purchase_code_unique() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.generation_code IS NOT NULL AND EXISTS (
    SELECT 1 FROM excluded_subject_purchases p
    WHERE p.organization_id = NEW.organization_id AND p.generation_code = NEW.generation_code AND p.id <> NEW.id
      AND NOT EXISTS (
        SELECT 1 FROM excluded_subject_purchase_voids v WHERE v.organization_id = p.organization_id AND v.purchase_id = p.id)
  ) THEN
    RAISE EXCEPTION 'EXCLUDED_SUBJECT_GENERATION_CODE_IN_USE: the electronic document is on another record of the organization' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_excluded_subject_purchases_code_unique BEFORE INSERT ON excluded_subject_purchases
  FOR EACH ROW EXECUTE FUNCTION check_excluded_subject_purchase_code_unique();

SELECT rls_apply_policy('excluded_subject_purchase_voids', 'organization');
