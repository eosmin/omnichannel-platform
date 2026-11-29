-- Rolls back 20270312100000_seller_index_decision_history: the history table of the decisions about the unreadable sellers, its triggers and its
-- function go, and `fiscal_settle_unreadable_seller` goes back to the body it had (no row of the history is written).
-- WHAT IS LOST: nothing, because it REFUSES to run while the history holds a row: it is the evidence of who decided, when and why (including the
-- decisions that a later one overwrote in the mark), and the table is append-only. A person who really means to drop it moves the evidence out first
-- and removes it on purpose (disabling the triggers of the table, as the owner). With no row it is safe to run twice.
-- ORDER: roll this back BEFORE 20270228100000 (the history points at the table of the marks that one drops).
BEGIN;
DO $guard$
DECLARE
  held boolean;
BEGIN
  -- Dynamic, so a second run (the table is gone) is not planned against a table that does not exist
  IF to_regclass('public.excluded_subject_seller_index_decisions') IS NOT NULL THEN
    -- The same order as `fiscal_settle_unreadable_seller` (the marks, then the history): a settle in flight holds the marks and waits for the history,
    -- so taking the history first would be a deadlock. The marks go first and the rollback waits for the settle to end
    IF to_regclass('public.excluded_subject_seller_index_marks') IS NOT NULL THEN
      EXECUTE 'LOCK TABLE public.excluded_subject_seller_index_marks IN SHARE ROW EXCLUSIVE MODE';
    END IF;
    -- No decision is written between the check and the DROP below (the lock lasts until the rollback ends): a person who settles meanwhile waits
    EXECUTE 'LOCK TABLE public.excluded_subject_seller_index_decisions IN ACCESS EXCLUSIVE MODE';
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.excluded_subject_seller_index_decisions)' INTO held;
    IF held THEN
      RAISE EXCEPTION 'a decision about an unreadable seller is in the history: archive it before rolling this migration back';
    END IF;
  END IF;
END
$guard$;
-- The function goes back to its body of 20270228100000 (only when it exists: after the rollback of that one it must not come back)
DO $restore$
BEGIN
  IF to_regprocedure('public.fiscal_settle_unreadable_seller(text, text, text, text)') IS NOT NULL THEN
    EXECUTE $f$
CREATE OR REPLACE FUNCTION fiscal_settle_unreadable_seller(p_organization_id text, p_purchase_id text, p_key_id text, p_reason text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    changed integer;
    person text := public.app_user_id();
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
                      AND (p.seller_document_hash IS NULL OR p.seller_document_hash NOT LIKE p_key_id || ':%'));
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed = 1;
  END
  $$
    $f$;
  END IF;
END
$restore$;
DROP TABLE IF EXISTS "excluded_subject_seller_index_decisions";
DROP FUNCTION IF EXISTS forbid_seller_index_decision_change();
COMMIT;
