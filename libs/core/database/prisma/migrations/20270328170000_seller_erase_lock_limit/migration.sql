-- DSR: the erasure of a seller after the retention gives up its locks after 5 seconds. 20270328160000 made the function wait for the advisory lock
-- `<organization>:dsr_seller_request` with no limit: a session that held it and stayed idle in a transaction hung the erasure for ever (platform_worker has
-- lock_timeout = 0 and the timeout of the JobContext is the client's, it does not cancel the wait of the server), and two organizations in that state took both
-- slots of the heavy queue. The function now carries `SET lock_timeout = '5s'` and answers -1 (could not look; the worker stops that organization's run and the
-- sweep of tomorrow decides again) when any lock of its body cannot be taken. Same signature, owner, SECURITY DEFINER and search_path; CREATE OR REPLACE keeps
-- the ACL (the worker only), which is stated again below so a reader does not have to trust that.
-- CONTRACT of the answer: n > 0 = the rows of the seller erased; 0 = a decision, "not now" (an open request, a seal, a document that is not final, the
-- clock, nothing left to erase); -1 = "I could not look": a lock was not taken in 5 s and nothing was written. The block of the handler is a subtransaction,
-- and the only write of the body is the single UPDATE (plus the local flag `app.fiscal_seller_erase`): a lock that times out inside the UPDATE (a trigger
-- waiting on another table) undoes that statement and the flag together, and after the UPDATE ends nothing that follows takes a lock, so an erasure that
-- completed is never undone by a later -1.
CREATE OR REPLACE FUNCTION fiscal_erase_seller_after_retention(p_organization_id text, p_hash text) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET lock_timeout = '5s'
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
    -- so they cannot wait for each other.
    -- The wait has a LIMIT: lock_timeout = 5 s on the function itself (the worker role has none, and the timeout of the JobContext is the client's: it does
    -- not cancel the wait of the server). A session that holds the lock and stays idle in its transaction used to hang the erasure for ever, and two such
    -- organizations took the two slots of the heavy queue. EVERY wait of the body is under that limit (this lock, the rows, the checks, the update and the
    -- triggers it fires), so the whole body is one block: when any lock cannot be taken in time the subtransaction ends, releases what it took and undoes what it
    -- wrote, and the answer is -1, not 0. 0 means the decision was "not now" (an open request, a seal, a document, the clock); -1 means "I could not look",
    -- and the worker stops the run of that organization at the first -1 (every other hash would wait the same 5 s behind the same lock) and decides again
    -- tomorrow. The cost is accepted: a request that takes longer than 5 s to open defers the erasure by a day, and nothing is lost.
    BEGIN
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
    EXCEPTION
      WHEN lock_not_available THEN
        RETURN -1;
    END;
  END
  $$;
REVOKE EXECUTE ON FUNCTION fiscal_erase_seller_after_retention(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fiscal_erase_seller_after_retention(text, text) TO platform_worker;
