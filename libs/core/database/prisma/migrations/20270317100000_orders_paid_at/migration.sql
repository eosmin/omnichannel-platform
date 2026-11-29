-- Step 4B.8b-2c PR3 (the sweep of E1): the day a payment became COMPLETED, so the sweep of the books may look for the advance entry that
-- never reached the queue.
--  * `orders.paid_at`: written from now on in the same update that sets `payment_status` to COMPLETED (a payment recorded by hand, or the
--    cash a carrier collected on delivery).
-- It is NULL in every row that exists today and the sweep never reads a NULL: an order paid before the books began, or paid and booked by
-- hand, may already be in the opening balance, and dating its payment by `updated_at` (which moves with any later write) could post the
-- advance twice. Nothing is written by this migration. Rollback: rollbacks/20270317100000_orders_paid_at.rollback.sql.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "paid_at" TIMESTAMP(3);
