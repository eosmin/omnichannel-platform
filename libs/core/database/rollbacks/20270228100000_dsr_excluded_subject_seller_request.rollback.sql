-- Rolls back 20270228100000_dsr_excluded_subject_seller_request: the functions, the table of the marks of the seller index, and the columns,
-- checks and index of the seller's request go. It REFUSES to run while any request of the seller kind exists (open or closed: a closed one is
-- the evidence of what was kept and why) or any mark was decided by a person (who decided, when and why is compliance evidence): archive them
-- first, then roll back. With none of those it is safe to run twice, with or without undecided marks (they are derived and are made again by
-- the nightly sweep).
BEGIN;
DO $guard$
DECLARE
  decided boolean;
BEGIN
  IF to_regclass('public.data_subject_requests') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'data_subject_requests' AND column_name = 'seller_document_hash')
     AND EXISTS (SELECT 1 FROM public.data_subject_requests WHERE type = 'excluded_subject_seller') THEN
    RAISE EXCEPTION 'a data request of a seller exists: archive it before rolling this migration back';
  END IF;
  -- The history of the decisions (20270312100000) points at the marks: its rollback goes first
  IF to_regclass('public.excluded_subject_seller_index_decisions') IS NOT NULL THEN
    RAISE EXCEPTION 'the history of the decisions about the unreadable sellers exists: roll back 20270312100000 first';
  END IF;
  -- Dynamic, so a second run (the table is gone) is not planned against a table that does not exist
  IF to_regclass('public.excluded_subject_seller_index_marks') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.excluded_subject_seller_index_marks WHERE settled_at IS NOT NULL)' INTO decided;
    IF decided THEN
      RAISE EXCEPTION 'a decision about an unreadable seller exists: archive it before rolling this migration back';
    END IF;
  END IF;
END
$guard$;
DROP FUNCTION IF EXISTS fiscal_claim_seller_index_alert(text, text);
DROP FUNCTION IF EXISTS fiscal_settle_unreadable_seller(text, text, text, text);
DROP FUNCTION IF EXISTS fiscal_flag_unreadable_seller(text, text, text);
DROP TABLE IF EXISTS "excluded_subject_seller_index_marks";
DROP FUNCTION IF EXISTS guard_seller_index_mark();
DROP INDEX IF EXISTS "uq_dsr_seller_open";
ALTER TABLE IF EXISTS "data_subject_requests" DROP CONSTRAINT IF EXISTS "chk_dsr_seller_gaps";
ALTER TABLE IF EXISTS "data_subject_requests" DROP CONSTRAINT IF EXISTS "chk_dsr_seller_fields";
ALTER TABLE IF EXISTS "data_subject_requests" DROP CONSTRAINT IF EXISTS "chk_dsr_seller_scope";
ALTER TABLE IF EXISTS "data_subject_requests"
  DROP COLUMN IF EXISTS "seller_index_gaps",
  DROP COLUMN IF EXISTS "seller_identity_proof_sealed",
  DROP COLUMN IF EXISTS "seller_purchase_ids",
  DROP COLUMN IF EXISTS "seller_document_hash";
COMMIT;
