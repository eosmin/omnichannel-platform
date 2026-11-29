-- Rolls back 20270317100000_orders_paid_at: the column that dated a payment goes away.
-- WHAT IS LOST: the day each payment was completed (the entries in the books keep their own day); the sweep of E1 must be rolled back in
-- the code first, because it reads the column. Safe to run twice.
-- ORDER: roll the code back before this script (the code writes the column).
BEGIN;
ALTER TABLE "orders" DROP COLUMN IF EXISTS "paid_at";
COMMIT;
