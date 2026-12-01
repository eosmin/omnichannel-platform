-- Rolls back 20270328160000_seller_erase_waits_for_request: the erasure of a seller after the retention goes back to the body it had in
-- 20270326100000, which does not take the advisory lock of the opening of a request (the interleaving of the two is possible again: an erasure can slip
-- between the read and the insert of a request for the same seller).
-- WHAT IS LOST: nothing of data. Safe to run twice (a function that already has the old body is left as it is).
-- It REFUSES to run (and changes nothing) when the body of the function is neither the one this migration left nor the one it replaced: somebody changed
-- it later, and putting the old text back would drop that change. The message names the md5 of the body it holds.
BEGIN;
DO $guard$
DECLARE
  current_md5 text;
BEGIN
  SELECT md5(p.prosrc) INTO current_md5
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'fiscal_erase_seller_after_retention';
  IF current_md5 IS NOT NULL AND current_md5 NOT IN ('b3bf081f818fe2f420c50806eff32f3a', '26fab75ab4338b89fb7a2555d47d6cbd') THEN
    RAISE EXCEPTION 'fiscal_erase_seller_after_retention was changed after 20270328160000 (md5 of its body: %): decide that change before rolling back', current_md5;
  END IF;
END
$guard$;

-- The body goes back only when the function exists: if 20270326100000 was already rolled back (it drops the function) there is nothing to restore, and
-- recreating it would leave a definer door over columns and helpers that are gone. Run this rollback BEFORE the one of 20270326100000.
DO $restore$
BEGIN
  IF to_regprocedure('public.fiscal_erase_seller_after_retention(text, text)') IS NOT NULL THEN
    EXECUTE $fn$CREATE OR REPLACE FUNCTION fiscal_erase_seller_after_retention(p_organization_id text, p_hash text) RETURNS integer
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
  $$;$fn$;
    REVOKE EXECUTE ON FUNCTION public.fiscal_erase_seller_after_retention(text, text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.fiscal_erase_seller_after_retention(text, text) TO platform_worker;
  END IF;
END
$restore$;

COMMIT;
