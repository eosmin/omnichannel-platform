-- The surplus of a cash-on-delivery remittance (TDD_18 §4.2 E5b, Step 4B.8b-2c PR5). A line of a confirmed remittance whose carrier reported MORE than the
-- guide was expected to bring, by more than the cap of its connection, is held OUT of the books: the entry of the remittance clears the receivable only for
-- what is not held, and the surplus waits as a pending hold until a person approves it (it is income) or rejects it (it is owed back to the carrier).
-- The decision is ONE move, pending to approved or rejected, never undone, and it goes only through decide_cod_surplus_hold().

-- The tolerance of a connection: 0 = any surplus is held (the default, so nothing enters the books unseen)
ALTER TABLE "carrier_connections" ADD COLUMN "surplus_cap_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "carrier_connections" ADD CONSTRAINT "chk_carrier_connections_surplus_cap" CHECK ("surplus_cap_cents" >= 0 AND "surplus_cap_cents" <= 100000000);

CREATE TABLE "cod_surplus_holds" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "remittance_id" TEXT NOT NULL,
    "line_id" TEXT NOT NULL,
    "shipment_id" TEXT NOT NULL,
    "surplus_cents" INTEGER NOT NULL,
    "cap_cents" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "decided_by" TEXT,
    "decided_at" TIMESTAMP(3),
    "reason_code" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),

    CONSTRAINT "cod_surplus_holds_pkey" PRIMARY KEY ("id"),
    -- Only what is MORE than the cap is held, and it is a positive amount
    CONSTRAINT "chk_cod_surplus_holds_amount" CHECK ("surplus_cents" > 0 AND "cap_cents" >= 0 AND "surplus_cents" > "cap_cents"),
    -- A hold is pending with no decision, or decided with who, when and a reason of the closed list that fits the decision
    CONSTRAINT "chk_cod_surplus_holds_decision" CHECK (
      ("status" = 'pending' AND "decided_by" IS NULL AND "decided_at" IS NULL AND "reason_code" IS NULL)
      OR ("status" = 'approved' AND "decided_by" IS NOT NULL AND length("decided_by") > 0 AND "decided_at" IS NOT NULL
          AND "reason_code" IN ('carrier_confirmed', 'customer_overpaid'))
      OR ("status" = 'rejected' AND "decided_by" IS NOT NULL AND length("decided_by") > 0 AND "decided_at" IS NOT NULL
          AND "reason_code" IN ('carrier_error', 'remittance_voided'))
    )
);

-- One hold per line: it is final
CREATE UNIQUE INDEX "cod_surplus_holds_line_id_key" ON "cod_surplus_holds"("line_id");
CREATE INDEX "cod_surplus_holds_store_id_status_idx" ON "cod_surplus_holds"("store_id", "status");
CREATE INDEX "cod_surplus_holds_remittance_id_idx" ON "cod_surplus_holds"("remittance_id");

ALTER TABLE "cod_surplus_holds" ADD CONSTRAINT "cod_surplus_holds_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cod_surplus_holds" ADD CONSTRAINT "cod_surplus_holds_line_id_fkey"
    FOREIGN KEY ("line_id") REFERENCES "cod_remittance_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The application roles read and ADD; they never change, remove or empty a hold (the privileges), and nobody else does either, the owner included (the
-- triggers). The one change that exists is the decision, made by the function below.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE cod_surplus_holds FROM platform_app, platform_worker;

CREATE FUNCTION forbid_cod_surplus_hold_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'COD_SURPLUS_HOLD_IMMUTABLE: % of % is not allowed, a surplus is only decided once', TG_OP, TG_TABLE_NAME;
END $$;

-- The only UPDATE that passes: pending to approved or rejected, with every other column as it was. A decision is never undone and the amount and the line
-- never move.
CREATE FUNCTION check_cod_surplus_hold_decision() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.status <> 'pending' OR NEW.status NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'COD_SURPLUS_HOLD_IMMUTABLE: a surplus that is % cannot become %', OLD.status, NEW.status;
  END IF;
  IF NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id OR NEW.store_id <> OLD.store_id
     OR NEW.remittance_id <> OLD.remittance_id OR NEW.line_id <> OLD.line_id OR NEW.shipment_id <> OLD.shipment_id
     OR NEW.surplus_cents <> OLD.surplus_cents OR NEW.cap_cents <> OLD.cap_cents OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'COD_SURPLUS_HOLD_IMMUTABLE: the amount and the line of a surplus never change';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_cod_surplus_holds_decision BEFORE UPDATE ON cod_surplus_holds
  FOR EACH ROW EXECUTE FUNCTION check_cod_surplus_hold_decision();
CREATE TRIGGER trg_cod_surplus_holds_no_delete BEFORE DELETE ON cod_surplus_holds
  FOR EACH ROW EXECUTE FUNCTION forbid_cod_surplus_hold_change();
CREATE TRIGGER trg_cod_surplus_holds_no_truncate BEFORE TRUNCATE ON cod_surplus_holds
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_cod_surplus_hold_change();

-- The application roles may INSERT (the confirmation of a remittance holds the surplus), so a statement of one of them could write a hold the books never
-- derived. The row is bound to the facts, whoever writes it: a PENDING hold of a line of a CONFIRMED remittance of that store, of that guide and of an
-- organization that owns the store, whose amount is what the line reported over what it expected, held against the cap its connection has right now.
CREATE FUNCTION check_cod_surplus_hold_bound() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.status <> 'pending' THEN
    RAISE EXCEPTION 'COD_SURPLUS_HOLD_UNBOUND: a surplus is born pending';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.cod_remittance_lines line
      JOIN public.cod_remittances remittance ON remittance.id = line.remittance_id AND remittance.store_id = line.store_id
      JOIN public.carrier_connections connection ON connection.id = remittance.connection_id AND connection.store_id = remittance.store_id
      JOIN public.stores store ON store.id = line.store_id
     WHERE line.id = NEW.line_id
       AND line.remittance_id = NEW.remittance_id
       AND line.shipment_id = NEW.shipment_id
       AND line.store_id = NEW.store_id
       AND line.excluded = false
       AND line.expected_cents IS NOT NULL
       AND line.reported_cents - line.expected_cents = NEW.surplus_cents
       AND remittance.status = 'confirmed'
       AND connection.surplus_cap_cents = NEW.cap_cents
       AND store.organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'COD_SURPLUS_HOLD_UNBOUND: the surplus of line % is not the one of a confirmed line of that store over the cap of its connection', NEW.line_id;
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION check_cod_surplus_hold_bound() FROM PUBLIC;
CREATE TRIGGER trg_cod_surplus_holds_bound BEFORE INSERT ON cod_surplus_holds
  FOR EACH ROW EXECUTE FUNCTION check_cod_surplus_hold_bound();

-- THE decision. It runs as the owner (the roles cannot UPDATE), so it checks by itself what the policies would: the hold must be of the store given. The
-- first call to reach a pending hold wins, the row is locked and the next one finds it decided (it answers 'already_decided', the service says 409). An
-- approval of a hold whose remittance was voided is refused ('remittance_voided'). `decided_by` is what the service reads from the request context, never
-- from a body; the reason must fit the decision (the table checks it too).
CREATE FUNCTION decide_cod_surplus_hold(p_hold_id text, p_store_id text, p_decision text, p_decided_by text, p_reason_code text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  hold public.cod_surplus_holds%ROWTYPE;
  remittance_status text;
  moved integer;
  remittance_id_of text;
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'COD_SURPLUS_HOLD_DECISION: % is not a decision', p_decision;
  END IF;
  -- The same order of locks as the void of a remittance: the remittance row first (shared: a decision does not change it), the hold after. A void that is
  -- ahead makes this wait and then see the remittance voided; a decision that is ahead makes the void wait and then count it as decided. Neither can slip
  -- between the other's check and its write. (remittance_id never changes, so reading it before the lock is safe.)
  SELECT remittance_id INTO remittance_id_of FROM public.cod_surplus_holds WHERE id = p_hold_id AND store_id = p_store_id;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  SELECT status INTO remittance_status FROM public.cod_remittances WHERE id = remittance_id_of AND store_id = p_store_id FOR SHARE;
  SELECT * INTO hold FROM public.cod_surplus_holds WHERE id = p_hold_id AND store_id = p_store_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF hold.status <> 'pending' THEN
    RETURN 'already_decided';
  END IF;
  -- The reason of the system and the state of the remittance go together, whoever calls: `remittance_voided` closes a hold only when its remittance is not
  -- confirmed (a statement of an application role cannot close a live surplus with no entry), and a person decides nothing of a remittance that is not
  -- confirmed (the surplus of a voided remittance is closed by its void, not decided).
  IF p_reason_code = 'remittance_voided' AND remittance_status IS NOT DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'COD_SURPLUS_HOLD_DECISION: the reason remittance_voided needs a remittance that is not confirmed';
  END IF;
  IF p_reason_code IS DISTINCT FROM 'remittance_voided' AND remittance_status IS DISTINCT FROM 'confirmed' THEN
    RETURN 'remittance_voided';
  END IF;
  UPDATE public.cod_surplus_holds
     SET status = p_decision, decided_by = p_decided_by, decided_at = (now() AT TIME ZONE 'UTC'), reason_code = p_reason_code
   WHERE id = hold.id AND status = 'pending';
  -- The lock above already makes the first call the only one to get here; the count says it again, so a decision is never reported that was not written
  GET DIAGNOSTICS moved = ROW_COUNT;
  IF moved <> 1 THEN
    RETURN 'already_decided';
  END IF;
  RETURN p_decision;
END $$;
REVOKE EXECUTE ON FUNCTION decide_cod_surplus_hold(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION decide_cod_surplus_hold(text, text, text, text, text) TO platform_app, platform_worker;

SELECT rls_apply_policy('cod_surplus_holds', 'store_or_organization');

-- The entries of a decision name the hold as their source: the lists the journal and its failures check are widened by one (finance-schema.spec compares them)
ALTER TABLE journal_entries DROP CONSTRAINT chk_journal_entries_source_type;
ALTER TABLE journal_entries
  ADD CONSTRAINT chk_journal_entries_source_type CHECK (source_type IS NULL OR source_type IN (
    'order', 'shipment', 'remittance', 'return', 'inventory_movement', 'purchase_receipt', 'supplier_payment', 'supplier_payment_return',
    'carrier_guide_movement', 'finance_transaction', 'manual', 'transfer_line', 'cod_surplus_hold'
  ));
ALTER TABLE finance_posting_failures DROP CONSTRAINT chk_finance_posting_failures_source_type;
ALTER TABLE finance_posting_failures
  ADD CONSTRAINT chk_finance_posting_failures_source_type CHECK (source_type IN (
    'order', 'shipment', 'remittance', 'return', 'inventory_movement', 'purchase_receipt', 'supplier_payment', 'supplier_payment_return',
    'carrier_guide_movement', 'finance_transaction', 'manual', 'transfer_line', 'cod_surplus_hold'
  ));
