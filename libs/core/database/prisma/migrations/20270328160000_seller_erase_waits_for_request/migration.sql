-- DSR: the erasure of a seller after the retention waits for the opening of a request for that seller. The api opens a request under the advisory lock
-- `<organization>:dsr_seller_request` (lockScope) and only READS the purchases of the hash, so the row locks the erasure takes never made it wait: the
-- erasure could slip between the read and the insert and erase the seller of a request that was being written, which then lived on purchases whose seller
-- was gone. The function takes the same lock BEFORE it holds the rows. Same signature, owner, SECURITY DEFINER and search_path; CREATE OR REPLACE keeps
-- the ACL (the worker only), which is stated again below so a reader does not have to trust that.
CREATE OR REPLACE FUNCTION fiscal_erase_seller_after_retention(p_organization_id text, p_hash text) RETURNS integer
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
    -- The opening of a request for the data of a seller (the api, DsrSellerService.open) takes this same advisory lock, reads the purchases of the hash and
    -- inserts the request in ONE unit, and it only READS the purchases: the row locks below never made it wait. Taken here BEFORE the rows, the erasure
    -- waits for a request that is being written and then sees it (the check of an open request below), and a request that comes after finds the seller
    -- erased and names nothing. The key is the one of lockScope (`<organization>:dsr_seller_request`, hashtextextended(key, 0)); both sides take it first,
    -- so they cannot wait for each other. The caller's lock_timeout (the worker sets none) decides how long it waits.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_organization_id || ':dsr_seller_request', 0));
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
