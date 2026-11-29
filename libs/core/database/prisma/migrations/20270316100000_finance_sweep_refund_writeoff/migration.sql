-- Step 4B.8b-2c PR2 (the sweep of E7 and E14): the day each action happened, so the sweep of the books may look for the entry that never
-- reached the queue.
--  * `order_returns.refunded_at`: the day the refund of a return was recorded (E14).
--  * `shipments.written_off_at`: the day the difference of a remittance line was written off (E7).
-- Both are NULL in every row that exists today and the sweep never reads a NULL: a refund or a write-off from before these columns may be
-- booked by hand already, and dating it by `updated_at` (which moves with any later write) could post it twice. Only what is recorded from
-- now on carries its day. Nothing is written by this migration. Rollback: rollbacks/20270316100000_finance_sweep_refund_writeoff.rollback.sql.
ALTER TABLE "order_returns" ADD COLUMN IF NOT EXISTS "refunded_at" TIMESTAMP(3);
ALTER TABLE "shipments" ADD COLUMN IF NOT EXISTS "written_off_at" TIMESTAMP(3);
