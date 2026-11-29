-- Step 7.2, DSR-seller PR 2a: the request for the data of the seller of a purchase from an excluded subject (a natural person who is neither a
-- customer nor a user), opened by a person of the organization. Rule 12 decisions are in the plan (block "DSR-seller PR 2a").
--  * `data_subject_requests` takes a new kind of request, `excluded_subject_seller`, which belongs to the ORGANIZATION and not to a store: its
--    `store_id` is NULL, and ONLY this kind may have it (a CHECK ties the two, so a customer's request can never lose its store and a seller's
--    request can never take one). The per-store review, the sweeps and the notices all filter by store, so they never see these rows.
--  * What the request keeps of the seller: the blind index it searched for (never the number or the name), the ids of the purchases it found and a
--    sealed text of the proof of identity that the reviewer wrote. The seller's number and name are never stored by the request.
--  * The decision to leave an unreadable seller out of the index lives in its own table (the purchases are immutable): one row per purchase
--    the nightly sweep could not index, written ONLY by SECURITY DEFINER functions (the applications hold no INSERT, UPDATE or DELETE on it).
-- Rollback: rollbacks/20270228100000_dsr_excluded_subject_seller_request.rollback.sql

ALTER TABLE "data_subject_requests"
  ADD COLUMN "seller_document_hash" TEXT,
  ADD COLUMN "seller_purchase_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "seller_identity_proof_sealed" BYTEA,
  ADD COLUMN "seller_index_gaps" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "data_subject_requests" ADD CONSTRAINT "chk_dsr_seller_scope"
  CHECK ((type = 'excluded_subject_seller') = (store_id IS NULL));
ALTER TABLE "data_subject_requests" ADD CONSTRAINT "chk_dsr_seller_fields"
  CHECK (
    (type = 'excluded_subject_seller' AND (seller_document_hash IS NULL OR seller_document_hash ~ '^s[0-9a-f]{8}:[0-9a-f]{64}$'))
    OR (type <> 'excluded_subject_seller' AND seller_document_hash IS NULL AND seller_identity_proof_sealed IS NULL
        AND cardinality(seller_purchase_ids) = 0 AND seller_index_gaps = 0)
  );
ALTER TABLE "data_subject_requests" ADD CONSTRAINT "chk_dsr_seller_gaps" CHECK (seller_index_gaps >= 0);

-- One open request per seller per organization (a duplicate would be two files on one person): the hash is the key while the request is open
CREATE UNIQUE INDEX "uq_dsr_seller_open" ON "data_subject_requests" ("organization_id", "seller_document_hash")
  WHERE type = 'excluded_subject_seller' AND seller_document_hash IS NOT NULL AND status IN ('manual_review', 'in_progress');

-- The purchases the nightly sweep could not index, and what was decided about them
CREATE TABLE "excluded_subject_seller_index_marks" (
  "organization_id" TEXT NOT NULL,
  "purchase_id" TEXT NOT NULL,
  "failure_code" TEXT NOT NULL,
  "flagged_at" TIMESTAMP(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  "alerted_on" DATE,
  "settled_by" TEXT,
  "settled_at" TIMESTAMP(3),
  "settle_reason" TEXT,
  CONSTRAINT "excluded_subject_seller_index_marks_pkey" PRIMARY KEY ("organization_id", "purchase_id"),
  CONSTRAINT "excluded_subject_seller_index_marks_purchase_fkey" FOREIGN KEY ("organization_id", "purchase_id")
    REFERENCES "excluded_subject_purchases"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "chk_seller_index_marks_settled" CHECK (
    (settled_at IS NULL AND settled_by IS NULL AND settle_reason IS NULL)
    OR (settled_at IS NOT NULL AND settled_by IS NOT NULL AND settle_reason IS NOT NULL)
  )
);

-- Written by the functions below and by nothing else: the applications read the table, they never change it
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE excluded_subject_seller_index_marks FROM platform_app, platform_worker;

CREATE FUNCTION guard_seller_index_mark() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.organization_id = OLD.organization_id AND NEW.purchase_id = OLD.purchase_id
     AND NEW.flagged_at = OLD.flagged_at
     -- a decision is taken once and never taken back or changed
     AND (OLD.settled_at IS NULL OR (NEW.settled_at IS NOT DISTINCT FROM OLD.settled_at AND NEW.settled_by IS NOT DISTINCT FROM OLD.settled_by
          AND NEW.settle_reason IS NOT DISTINCT FROM OLD.settle_reason)) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'SELLER_INDEX_MARK_IMMUTABLE: % of a mark of the seller index is not allowed', TG_OP;
END $$;
CREATE TRIGGER trg_seller_index_marks_guard BEFORE INSERT OR UPDATE OR DELETE ON excluded_subject_seller_index_marks
  FOR EACH ROW EXECUTE FUNCTION guard_seller_index_mark();
CREATE TRIGGER trg_seller_index_marks_no_truncate BEFORE TRUNCATE ON excluded_subject_seller_index_marks
  FOR EACH STATEMENT EXECUTE FUNCTION guard_seller_index_mark();

SELECT rls_apply_policy('excluded_subject_seller_index_marks', 'organization');

-- The sweep says "this seller cannot be indexed" (a seal that no key opens). Idempotent; a decided mark keeps its decision.
CREATE FUNCTION fiscal_flag_unreadable_seller(p_organization_id text, p_purchase_id text, p_failure_code text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF p_organization_id IS NULL OR NOT (p_organization_id = ANY (public.app_organization_ids())) THEN
      RAISE EXCEPTION 'the organization is not in the context of the caller' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_failure_code IS NULL OR p_failure_code !~ '^[a-z_]{1,64}$' THEN
      RAISE EXCEPTION 'a mark needs the code of the failure' USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO public.excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code)
    VALUES (p_organization_id, p_purchase_id, p_failure_code)
    ON CONFLICT (organization_id, purchase_id) DO UPDATE SET failure_code = EXCLUDED.failure_code
      WHERE public.excluded_subject_seller_index_marks.settled_at IS NULL;
  END
  $$;
REVOKE EXECUTE ON FUNCTION fiscal_flag_unreadable_seller(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fiscal_flag_unreadable_seller(text, text, text) TO platform_worker;

-- A person of the organization settles one unreadable seller: it stops counting as pending (so the requests for sellers' data work again) and
-- stays listed, with who decided and when. Compare-and-swap on the state: the mark must be flagged by the sweep and not decided, and the
-- purchase must still be pending under the current key (a seller that was indexed meanwhile, or one that the sweep never flagged, is refused).
CREATE FUNCTION fiscal_settle_unreadable_seller(p_organization_id text, p_purchase_id text, p_key_id text, p_user_id text, p_reason text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    changed integer;
  BEGIN
    IF p_organization_id IS NULL OR NOT (p_organization_id = ANY (public.app_organization_ids())) THEN
      RAISE EXCEPTION 'the organization is not in the context of the caller' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_key_id IS NULL OR p_key_id !~ '^s[0-9a-f]{8}$' OR p_user_id IS NULL OR p_user_id = '' THEN
      RAISE EXCEPTION 'a decision needs the key and the person' USING ERRCODE = 'check_violation';
    END IF;
    IF p_reason IS NULL OR p_reason !~ '^[a-z_]{1,64}$' THEN
      RAISE EXCEPTION 'a decision needs a code of reason' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE public.excluded_subject_seller_index_marks m
       SET settled_by = p_user_id, settled_at = now() AT TIME ZONE 'UTC', settle_reason = p_reason
     WHERE m.organization_id = p_organization_id AND m.purchase_id = p_purchase_id AND m.settled_at IS NULL
       AND EXISTS (SELECT 1 FROM public.excluded_subject_purchases p
                    WHERE p.organization_id = m.organization_id AND p.id = m.purchase_id
                      AND (p.seller_document_hash IS NULL OR p.seller_document_hash NOT LIKE p_key_id || ':%'));
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed = 1;
  END
  $$;
REVOKE EXECUTE ON FUNCTION fiscal_settle_unreadable_seller(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fiscal_settle_unreadable_seller(text, text, text, text, text) TO platform_app;

-- The alert of the day: ONE per organization and UTC day, however many times the sweep is retried or how many marks there are. It covers the
-- undecided marks whose purchase is STILL pending under the current key (a seller that became readable and was indexed later no longer counts).
-- Returns how many it covers (0 = nothing to tell, or already told today).
CREATE FUNCTION fiscal_claim_seller_index_alert(p_organization_id text, p_key_id text) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    today date := (now() AT TIME ZONE 'UTC')::date;
    changed integer;
  BEGIN
    IF p_organization_id IS NULL OR NOT (p_organization_id = ANY (public.app_organization_ids())) THEN
      RAISE EXCEPTION 'the organization is not in the context of the caller' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_key_id IS NULL OR p_key_id !~ '^s[0-9a-f]{8}$' THEN
      RAISE EXCEPTION 'an alert needs the key' USING ERRCODE = 'check_violation';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seller-index-alert:' || p_organization_id, 0));
    IF EXISTS (SELECT 1 FROM public.excluded_subject_seller_index_marks WHERE organization_id = p_organization_id AND alerted_on = today) THEN
      RETURN 0;
    END IF;
    UPDATE public.excluded_subject_seller_index_marks m SET alerted_on = today
     WHERE m.organization_id = p_organization_id AND m.settled_at IS NULL
       AND EXISTS (SELECT 1 FROM public.excluded_subject_purchases p
                    WHERE p.organization_id = m.organization_id AND p.id = m.purchase_id
                      AND (p.seller_document_hash IS NULL OR p.seller_document_hash NOT LIKE p_key_id || ':%'));
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
  END
  $$;
REVOKE EXECUTE ON FUNCTION fiscal_claim_seller_index_alert(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fiscal_claim_seller_index_alert(text, text) TO platform_worker;
