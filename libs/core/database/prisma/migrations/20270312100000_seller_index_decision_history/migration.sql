-- The history of the decisions about the unreadable sellers (Step 7.2, DSR-seller). The mark of a seller keeps ONE decision (the last), and a decision
-- taken again under another key (a rotation made the first stale) overwrote who decided, when and why: the earlier decision was lost. Every decision
-- is now also written, in the same statement of the function that takes it, as a row of a table of its own that nobody can change or remove.
-- The mark stays what it is (the current decision, which the counts and the alert read); this table is the evidence.
-- Written ONLY by `fiscal_settle_unreadable_seller` (SECURITY DEFINER): the applications hold no INSERT, UPDATE or DELETE on it.
CREATE TABLE "excluded_subject_seller_index_decisions" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "purchase_id" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "decided_by" TEXT NOT NULL,
    "decided_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "excluded_subject_seller_index_decisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "excluded_subject_seller_index_decisions_mark_fkey" FOREIGN KEY ("organization_id", "purchase_id")
      REFERENCES "excluded_subject_seller_index_marks"("organization_id", "purchase_id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "chk_seller_index_decisions_key" CHECK (key_id ~ '^s[0-9a-f]{8}$'),
    CONSTRAINT "chk_seller_index_decisions_reason" CHECK (reason ~ '^[a-z_]{1,64}$')
);
CREATE INDEX "excluded_subject_seller_index_decisions_mark_idx"
    ON "excluded_subject_seller_index_decisions"("organization_id", "purchase_id", "decided_at");

-- What the marks hold today: the current decision of each decided mark is the first row of its history
INSERT INTO excluded_subject_seller_index_decisions (id, organization_id, purchase_id, key_id, reason, decided_by, decided_at)
SELECT gen_random_uuid()::text, organization_id, purchase_id, settled_key_id,
       -- The function only writes a code of this form; a mark fixed by hand with another text must not stop the migration
       CASE WHEN settle_reason ~ '^[a-z_]{1,64}$' THEN settle_reason ELSE 'legacy_reason' END,
       settled_by, settled_at
  FROM excluded_subject_seller_index_marks WHERE settled_at IS NOT NULL;

-- Append-only: the application roles never write it (the function does, as the owner), and nobody changes or removes a row, the owner of the table
-- included (the triggers). The function is its own, so rolling back another migration never breaks these triggers.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE excluded_subject_seller_index_decisions FROM platform_app, platform_worker;

CREATE FUNCTION forbid_seller_index_decision_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'SELLER_INDEX_DECISION_IMMUTABLE: % of % is not allowed, the history of the decisions is append-only', TG_OP, TG_TABLE_NAME;
END $$;
CREATE TRIGGER trg_seller_index_decisions_append_only BEFORE UPDATE OR DELETE ON excluded_subject_seller_index_decisions
  FOR EACH ROW EXECUTE FUNCTION forbid_seller_index_decision_change();
CREATE TRIGGER trg_seller_index_decisions_no_truncate BEFORE TRUNCATE ON excluded_subject_seller_index_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_seller_index_decision_change();

SELECT rls_apply_policy('excluded_subject_seller_index_decisions', 'organization');

-- The same function as before (the same checks, the same compare-and-swap on the mark), plus the row of the history written from what the UPDATE
-- itself wrote (RETURNING), so the two cannot differ and a decision that changes nothing writes nothing.
CREATE OR REPLACE FUNCTION fiscal_settle_unreadable_seller(p_organization_id text, p_purchase_id text, p_key_id text, p_reason text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    person text := public.app_user_id();
    decided_at_value timestamp;
    changed integer;
  BEGIN
    IF p_organization_id IS NULL OR NOT (p_organization_id = ANY (public.app_organization_ids())) THEN
      RAISE EXCEPTION 'the organization is not in the context of the caller' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF person IS NULL THEN
      RAISE EXCEPTION 'a decision needs the person of the context' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_key_id IS NULL OR p_key_id !~ '^s[0-9a-f]{8}$' THEN
      RAISE EXCEPTION 'a decision needs the key' USING ERRCODE = 'check_violation';
    END IF;
    IF p_reason IS NULL OR p_reason !~ '^[a-z_]{1,64}$' THEN
      RAISE EXCEPTION 'a decision needs a code of reason' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE public.excluded_subject_seller_index_marks m
       SET settled_by = person, settled_at = now() AT TIME ZONE 'UTC', settle_reason = p_reason, settled_key_id = p_key_id
     WHERE m.organization_id = p_organization_id AND m.purchase_id = p_purchase_id
       AND (m.settled_at IS NULL OR m.settled_key_id IS DISTINCT FROM p_key_id)
       AND EXISTS (SELECT 1 FROM public.excluded_subject_purchases p
                    WHERE p.organization_id = m.organization_id AND p.id = m.purchase_id
                      AND (p.seller_document_hash IS NULL OR p.seller_document_hash NOT LIKE p_key_id || ':%'))
    RETURNING m.settled_at INTO decided_at_value;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 1 THEN
      INSERT INTO public.excluded_subject_seller_index_decisions (id, organization_id, purchase_id, key_id, reason, decided_by, decided_at)
      VALUES (gen_random_uuid()::text, p_organization_id, p_purchase_id, p_key_id, p_reason, person, decided_at_value);
    END IF;
    RETURN changed = 1;
  END
  $$;
