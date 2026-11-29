-- Rolls back 20270311100000_single_opening_balance: the trigger that refuses a second opening balance goes with its function.
-- WHAT IS LOST: nothing stored (it keeps no data); a second opening balance can be written again. Safe to run twice.
BEGIN;
DROP TRIGGER IF EXISTS trg_journal_entries_single_opening ON journal_entries;
DROP FUNCTION IF EXISTS check_single_opening_balance();
COMMIT;
