-- The erasure of the seller of a purchase from an excluded subject when the retention of the purchase ends (Step 7.2, DSR-seller PR 3).
-- WHAT IT DOES: the purchase itself is never deleted or anonymised (it is the source of the annex and of the books); only the sealed seller and its
-- blind index leave, TOGETHER, once the retention of EVERY record of that seller has ended and nothing is open about them. `seller_encrypted` is
-- NOT NULL, so "erased" is an empty value plus `seller_erased_at` (a CHECK pairs them). The table stays immutable: the guard lets through, with the
-- door of the erasure open (the setting AND the owner of the erasure function), exactly one change of one row: seal to empty, hash to NULL and the
-- date set, the three at once, with every other column as before. The re-seal and the index doors cannot set the date.
-- The date is computed HERE, never passed: the end of the retention of a seller is 31 December of the year of their LAST record (a purchase, its void,
-- or any fiscal document of any store made for it: issued, created or voided) plus ten years, and `today` is read from the clock of the database.
-- The ten years are an inference of the project (not a reading of the law by the accountant yet); the plan keeps the question open.
-- Rollback: rollbacks/20270326100000_seller_erase_after_retention.rollback.sql (it REFUSES to run while a row is erased)
ALTER TABLE "excluded_subject_purchases" ADD COLUMN "seller_erased_at" TIMESTAMP(3);
ALTER TABLE "excluded_subject_purchases" ADD CONSTRAINT "chk_excluded_subject_purchases_seller_erased"
  CHECK ((seller_erased_at IS NULL) = (octet_length(seller_encrypted) > 0)
         AND (seller_erased_at IS NULL OR seller_document_hash IS NULL));

-- The shape check of the seal (20270215100000) holds for every live seller; an erased one is an empty value on purpose
ALTER TABLE "excluded_subject_purchases" DROP CONSTRAINT "chk_excluded_subject_purchases_seller";
ALTER TABLE "excluded_subject_purchases" ADD CONSTRAINT "chk_excluded_subject_purchases_seller"
  CHECK (seller_erased_at IS NOT NULL OR fiscal_reseal_shape_ok(seller_encrypted));

CREATE FUNCTION fiscal_seller_erase_door_open() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT pg_catalog.current_setting('app.fiscal_seller_erase', true) = 'on'
       AND current_user = (
         SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
         WHERE p.oid = pg_catalog.to_regprocedure('public.fiscal_erase_seller_after_retention(text, text)')
       )
  $$;

CREATE OR REPLACE FUNCTION guard_excluded_subject_purchase() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW.organization_id, NEW.client_key, NEW.purchased_on, NEW.seller_document_type, NEW.document_series, NEW.generation_code,
        NEW.amount_cents, NEW.vat_withheld_cents, NEW.income_tax_withheld_cents, NEW.operation_type, NEW.expense_class, NEW.sector,
        NEW.cost_type, NEW.created_by, NEW.created_at)
       IS NOT DISTINCT FROM
       (OLD.id, OLD.organization_id, OLD.client_key, OLD.purchased_on, OLD.seller_document_type, OLD.document_series, OLD.generation_code,
        OLD.amount_cents, OLD.vat_withheld_cents, OLD.income_tax_withheld_cents, OLD.operation_type, OLD.expense_class, OLD.sector,
        OLD.cost_type, OLD.created_by, OLD.created_at) THEN
      -- The erasure: the three changes together, from a live seller, and never in the future
      IF public.fiscal_seller_erase_door_open()
         AND OLD.seller_erased_at IS NULL AND octet_length(OLD.seller_encrypted) > 0 AND OLD.seller_document_hash IS NOT NULL
         AND NEW.seller_erased_at IS NOT NULL AND NEW.seller_erased_at <= (pg_catalog.now() AT TIME ZONE 'UTC')
         AND octet_length(NEW.seller_encrypted) = 0 AND NEW.seller_document_hash IS NULL THEN
        RETURN NEW;
      END IF;
      -- The re-seal and the index: as before, and the date of the erasure never moves through them
      IF public.fiscal_reseal_door_open()
         AND NEW.seller_erased_at IS NOT DISTINCT FROM OLD.seller_erased_at
         -- The seal and the hash never change in one statement: a re-seal that also moved the hash would turn the index into a place to hide a change
         AND (NEW.seller_encrypted IS NOT DISTINCT FROM OLD.seller_encrypted
              OR NEW.seller_document_hash IS NOT DISTINCT FROM OLD.seller_document_hash) THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'EXCLUDED_SUBJECT_IMMUTABLE: a purchase from an excluded subject is never changed or deleted';
END $$;

-- The blind index of an organization is NOT settled while a live purchase has no hash and no mark (the sweep has not indexed it yet) or while its
-- live hashes are under more than one key id (a rotation in flight): the same person is then spread over several hashes, and the records of one hash
-- would say the retention ended when a later purchase of the same seller (under another hash, or none) says it did not. Nothing is erased meanwhile.
-- A purchase marked unreadable (hash NULL with a mark) is the decision of Step 7.2 and does not hold the others.
CREATE FUNCTION fiscal_seller_index_unsettled(p_organization_id text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT EXISTS (
             SELECT 1 FROM public.excluded_subject_purchases p
              WHERE p.organization_id = p_organization_id AND p.seller_erased_at IS NULL AND p.seller_document_hash IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.excluded_subject_seller_index_marks m
                                 WHERE m.organization_id = p.organization_id AND m.purchase_id = p.id))
        OR (SELECT pg_catalog.count(DISTINCT pg_catalog.split_part(p.seller_document_hash, ':', 1))
              FROM public.excluded_subject_purchases p
             WHERE p.organization_id = p_organization_id AND p.seller_erased_at IS NULL AND p.seller_document_hash IS NOT NULL) > 1
  $$;
REVOKE EXECUTE ON FUNCTION fiscal_seller_index_unsettled(text) FROM PUBLIC;

-- The hashes of one organization whose seller MAY be due, after `p_after`, by the purchases alone (a cheap filter on the index; the erasure function
-- decides with every record). The caller pages with the last hash it got. No hash is the value of a document: it is the blind index.
CREATE FUNCTION fiscal_seller_erase_due_hashes(p_organization_id text, p_after text, p_limit integer) RETURNS SETOF text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF p_organization_id IS NULL OR NOT (p_organization_id = ANY (public.app_organization_ids())) THEN
      RAISE EXCEPTION 'the organization is not in the context of the caller' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
      RAISE EXCEPTION 'the page is 1 to 1000 hashes' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- A rotation of the index key in flight, or a purchase the sweep has not indexed yet: the seller of a hash may have other rows under another key
    -- or under none, so no hash is decided now (see the erasure function)
    IF public.fiscal_seller_index_unsettled(p_organization_id) THEN
      RETURN;
    END IF;
    RETURN QUERY
      SELECT p.seller_document_hash
        FROM public.excluded_subject_purchases p
       WHERE p.organization_id = p_organization_id
         AND p.seller_erased_at IS NULL
         AND p.seller_document_hash IS NOT NULL
         AND (p_after IS NULL OR p.seller_document_hash > p_after)
         -- A hash something holds is not listed (a held seller would otherwise fill the page every night and starve the ones after it); the erasure
         -- function rechecks all of it under the lock, so this is only a filter
         AND NOT EXISTS (SELECT 1 FROM public.excluded_subject_seller_index_marks m
                          WHERE m.organization_id = p.organization_id AND m.purchase_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM public.data_subject_requests r
                          WHERE r.organization_id = p.organization_id AND r.type = 'excluded_subject_seller'
                            AND r.status IN ('pending_verification', 'in_progress', 'manual_review')
                            AND (r.seller_document_hash = p.seller_document_hash OR p.id = ANY (r.seller_purchase_ids)))
         AND NOT EXISTS (SELECT 1 FROM public.fiscal_documents d
                          WHERE d.organization_id = p.organization_id AND d.purchase_id = p.id
                            AND NOT (d.status = 'voided' OR (d.status = 'accepted' AND d.void_event_code IS NULL AND d.void_claim_key IS NULL)))
       GROUP BY p.seller_document_hash
      HAVING pg_catalog.make_date((pg_catalog.date_part('year', GREATEST(pg_catalog.max(p.purchased_on), pg_catalog.max(p.created_at)::date))::integer) + 10, 12, 31)
             < (pg_catalog.now() AT TIME ZONE 'UTC')::date
       ORDER BY p.seller_document_hash
       LIMIT p_limit;
  END
  $$;
REVOKE EXECUTE ON FUNCTION fiscal_seller_erase_due_hashes(text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fiscal_seller_erase_due_hashes(text, text, integer) TO platform_worker;

-- Erases the seller of ALL the purchases of one hash in one organization, or none. Returns how many rows it erased (0 when something holds them).
CREATE FUNCTION fiscal_erase_seller_after_retention(p_organization_id text, p_hash text) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    -- `today` is the UTC date, and `purchased_on` is the local date of El Salvador (UTC-6): near the end of a year the erasure can come up to about
    -- six hours before the local deadline. Accepted on purpose (the criterion is already the conservative one: 31 December of the year of the last
    -- record plus ten years, not the date of each document); nothing here converts the zone.
    today date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
    last_record date;
    erased integer;
  BEGIN
    IF p_organization_id IS NULL OR NOT (p_organization_id = ANY (public.app_organization_ids())) THEN
      RAISE EXCEPTION 'the organization is not in the context of the caller' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_hash IS NULL OR p_hash !~ '^s[0-9a-f]{8}:[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'an erasure needs the hash of a seller' USING ERRCODE = 'check_violation';
    END IF;
    -- The rows are held BEFORE anything is read: a document made for one of them takes a share of this row, so it either is seen below or waits
    PERFORM 1 FROM public.excluded_subject_purchases
      WHERE organization_id = p_organization_id AND seller_document_hash = p_hash AND seller_erased_at IS NULL
      ORDER BY id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN 0;
    END IF;
    IF public.fiscal_seller_index_unsettled(p_organization_id) THEN
      RETURN 0;
    END IF;
    -- A seller whose seal a person has not settled is not erased (an unreadable seller is a decision of Step 7.2, not of the clock)
    IF EXISTS (SELECT 1 FROM public.excluded_subject_seller_index_marks m
                 JOIN public.excluded_subject_purchases p ON p.organization_id = m.organization_id AND p.id = m.purchase_id
                WHERE p.organization_id = p_organization_id AND p.seller_document_hash = p_hash) THEN
      RETURN 0;
    END IF;
    -- A request for the data of this seller that is not closed
    IF EXISTS (SELECT 1 FROM public.data_subject_requests r
                WHERE r.organization_id = p_organization_id AND r.type = 'excluded_subject_seller' AND (r.seller_document_hash = p_hash
                       OR r.seller_purchase_ids && ARRAY(SELECT p.id FROM public.excluded_subject_purchases p
                                                          WHERE p.organization_id = p_organization_id AND p.seller_document_hash = p_hash))
                  AND r.status IN ('pending_verification', 'in_progress', 'manual_review')) THEN
      RETURN 0;
    END IF;
    -- A document that is not final: anything but voided, or accepted with no invalidation in flight (a rejected one can be queued again)
    IF EXISTS (SELECT 1 FROM public.fiscal_documents d
                 JOIN public.excluded_subject_purchases p ON p.organization_id = d.organization_id AND p.id = d.purchase_id
                WHERE p.organization_id = p_organization_id AND p.seller_document_hash = p_hash
                  AND NOT (d.status = 'voided' OR (d.status = 'accepted' AND d.void_event_code IS NULL AND d.void_claim_key IS NULL))) THEN
      RETURN 0;
    END IF;
    SELECT pg_catalog.max(day) INTO last_record FROM (
      SELECT p.purchased_on AS day FROM public.excluded_subject_purchases p
        WHERE p.organization_id = p_organization_id AND p.seller_document_hash = p_hash
      UNION ALL
      SELECT p.created_at::date FROM public.excluded_subject_purchases p
        WHERE p.organization_id = p_organization_id AND p.seller_document_hash = p_hash
      UNION ALL
      SELECT v.voided_at::date FROM public.excluded_subject_purchase_voids v
        JOIN public.excluded_subject_purchases p ON p.organization_id = v.organization_id AND p.id = v.purchase_id
        WHERE p.organization_id = p_organization_id AND p.seller_document_hash = p_hash
      UNION ALL
      SELECT GREATEST(d.issued_at::date, d.created_at::date, d.voided_at::date) FROM public.fiscal_documents d
        JOIN public.excluded_subject_purchases p ON p.organization_id = d.organization_id AND p.id = d.purchase_id
        WHERE p.organization_id = p_organization_id AND p.seller_document_hash = p_hash
    ) records;
    IF last_record IS NULL OR pg_catalog.make_date(pg_catalog.date_part('year', last_record)::integer + 10, 12, 31) >= today THEN
      RETURN 0;
    END IF;
    PERFORM pg_catalog.set_config('app.fiscal_seller_erase', 'on', true);
    UPDATE public.excluded_subject_purchases
       SET seller_encrypted = '\x'::bytea, seller_document_hash = NULL,
           seller_erased_at = pg_catalog.date_trunc('milliseconds', pg_catalog.now() AT TIME ZONE 'UTC')
     WHERE organization_id = p_organization_id AND seller_document_hash = p_hash AND seller_erased_at IS NULL;
    GET DIAGNOSTICS erased = ROW_COUNT;
    PERFORM pg_catalog.set_config('app.fiscal_seller_erase', 'off', true);
    RETURN erased;
  END
  $$;
REVOKE EXECUTE ON FUNCTION fiscal_erase_seller_after_retention(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fiscal_erase_seller_after_retention(text, text) TO platform_worker;
