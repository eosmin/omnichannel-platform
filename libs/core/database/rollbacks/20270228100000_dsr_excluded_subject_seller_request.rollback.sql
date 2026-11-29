-- Rolls back 20270228100000_dsr_excluded_subject_seller_request: the functions, the table of the marks of the seller index, and the columns,
-- checks and index of the seller's request go. A request of the seller kind has no meaning without them, so the rows of that kind are removed
-- first (they hold no data of the seller: a hash and ids). Safe to run twice, with or without rows.
BEGIN;
DROP FUNCTION IF EXISTS fiscal_claim_seller_index_alert(text, text);
DROP FUNCTION IF EXISTS fiscal_settle_unreadable_seller(text, text, text, text, text);
DROP FUNCTION IF EXISTS fiscal_flag_unreadable_seller(text, text, text);
DROP TABLE IF EXISTS "excluded_subject_seller_index_marks";
DROP FUNCTION IF EXISTS guard_seller_index_mark();
DO $rollback$
BEGIN
  IF to_regclass('public.data_subject_requests') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'data_subject_requests' AND column_name = 'seller_document_hash') THEN
    -- the requests of the seller kind (store_id NULL) cannot outlive the check that allows it
    DELETE FROM data_subject_requests WHERE type = 'excluded_subject_seller';
  END IF;
END
$rollback$;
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
