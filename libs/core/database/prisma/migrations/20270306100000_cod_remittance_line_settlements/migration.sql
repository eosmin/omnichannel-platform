-- What a confirmed remittance cleared, line by line, AT THE MOMENT its entry was posted (4B.8b-2c, debt (ay) of 4B.6b-1). The entry of the remittance (E5)
-- clears the carrier's receivable and payable by an amount that depends on what the earlier remittances of the same guide cleared, on the flag of the
-- connection and on the estimate of E4 of that day. The next remittance of the guide and the write-off of a difference (E7) used to REBUILD that figure
-- from the current rows of the earlier remittances, so voiding one, or flipping the flag, moved what a later entry counted as cleared. They now read this
-- table: what was cleared is the fact that was posted, never computed again. A line whose remittance was posted before this table has no row ("legacy"):
-- it is still replayed from its current row, as before, and the plan names that limit.
CREATE TABLE "cod_remittance_line_settlements" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "remittance_id" TEXT NOT NULL,
    "line_id" TEXT NOT NULL,
    "shipment_id" TEXT NOT NULL,
    "entry_id" TEXT NOT NULL,
    "reported_cents" INTEGER NOT NULL,
    "deducted_cents" INTEGER NOT NULL,
    "cleared_cents" INTEGER NOT NULL,
    "kept_fee" BOOLEAN NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),

    CONSTRAINT "cod_remittance_line_settlements_pkey" PRIMARY KEY ("id"),
    -- What the line clears of the receivable is what it reported plus what the carrier took out of the cash: the figure cannot disagree with its parts
    CONSTRAINT "chk_cod_remittance_line_settlements_cleared" CHECK ("cleared_cents" = "reported_cents" + "deducted_cents" AND "deducted_cents" >= 0)
);

-- One settlement per line: it is final
CREATE UNIQUE INDEX "cod_remittance_line_settlements_line_id_key" ON "cod_remittance_line_settlements"("line_id");
CREATE INDEX "cod_remittance_line_settlements_shipment_id_idx" ON "cod_remittance_line_settlements"("shipment_id");
CREATE INDEX "cod_remittance_line_settlements_remittance_id_idx" ON "cod_remittance_line_settlements"("remittance_id");

ALTER TABLE "cod_remittance_line_settlements" ADD CONSTRAINT "cod_remittance_line_settlements_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cod_remittance_line_settlements" ADD CONSTRAINT "cod_remittance_line_settlements_line_id_fkey"
    FOREIGN KEY ("line_id") REFERENCES "cod_remittance_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cod_remittance_line_settlements" ADD CONSTRAINT "cod_remittance_line_settlements_entry_fkey"
    FOREIGN KEY ("organization_id", "entry_id") REFERENCES "journal_entries"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-only: the application roles read and add, never change, remove or empty it (the privileges), and nobody else either, the owner of the table
-- included (the triggers). The function is its own, so rolling back another migration never breaks these triggers.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE cod_remittance_line_settlements FROM platform_app, platform_worker;

CREATE FUNCTION forbid_cod_remittance_line_settlement_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'COD_REMITTANCE_LINE_SETTLEMENT_IMMUTABLE: % of % is not allowed, what a remittance cleared is append-only', TG_OP, TG_TABLE_NAME;
END $$;

CREATE TRIGGER trg_cod_remittance_line_settlements_append_only BEFORE UPDATE OR DELETE ON cod_remittance_line_settlements
  FOR EACH ROW EXECUTE FUNCTION forbid_cod_remittance_line_settlement_change();
CREATE TRIGGER trg_cod_remittance_line_settlements_no_truncate BEFORE TRUNCATE ON cod_remittance_line_settlements
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_cod_remittance_line_settlement_change();

-- The application roles may INSERT (the books post through the service), so a statement of one of them (an injection, a script) could write a row that the
-- books never posted and falsify what a later remittance or a write-off counts as cleared. The row is therefore bound to the facts, whoever writes it: it must
-- name the line of the remittance it says, the guide and the store of that line, an organization that owns that store, and THE ENTRY OF THAT REMITTANCE'S
-- CONFIRMATION in that organization (the key the books give it). A row for a line whose remittance has no entry, or points at another entry, is refused.
CREATE FUNCTION check_cod_remittance_line_settlement() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM public.cod_remittance_lines line
      JOIN public.cod_remittances remittance ON remittance.id = line.remittance_id AND remittance.store_id = line.store_id
      JOIN public.stores store ON store.id = line.store_id
      JOIN public.journal_entries entry
        ON entry.id = NEW.entry_id
       AND entry.organization_id = store.organization_id
       AND entry.idempotency_key = 'remittance:' || remittance.id || ':confirm'
       AND entry.type = 'cod_remittance'
       AND entry.source_type = 'remittance'
       AND entry.source_id = remittance.id
     WHERE line.id = NEW.line_id
       AND line.remittance_id = NEW.remittance_id
       AND line.shipment_id = NEW.shipment_id
       AND line.store_id = NEW.store_id
       AND store.organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'COD_REMITTANCE_LINE_SETTLEMENT_UNBOUND: the settlement of line % names a line, a guide or an entry that is not the one of its confirmation', NEW.line_id;
  END IF;
  RETURN NEW;
END $$;
-- It runs as the owner so that the check does not depend on the organization context or the policies of whoever writes; every statement is bounded by the ids
-- of the NEW row, and the function writes nothing. A trigger function cannot be called anyway, and PUBLIC holds no EXECUTE.
REVOKE EXECUTE ON FUNCTION check_cod_remittance_line_settlement() FROM PUBLIC;

CREATE TRIGGER trg_cod_remittance_line_settlements_bound BEFORE INSERT ON cod_remittance_line_settlements
  FOR EACH ROW EXECUTE FUNCTION check_cod_remittance_line_settlement();

SELECT rls_apply_policy('cod_remittance_line_settlements', 'organization');
