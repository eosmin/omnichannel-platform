-- Rolls back 20270316100000_finance_sweep_refund_writeoff: the two columns that dated a refund and a write-off go away.
-- WHAT IS LOST: the day each refund of a return and each write-off of a remittance difference was recorded (the entries in the books keep
-- their own day); the sweep of E7 and E14 must be rolled back in the code first, because it reads them. Safe to run twice.
-- ORDER: roll the code back before this script (the code writes the columns).
BEGIN;
ALTER TABLE "order_returns" DROP COLUMN IF EXISTS "refunded_at";
ALTER TABLE "shipments" DROP COLUMN IF EXISTS "written_off_at";
COMMIT;
