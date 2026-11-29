-- Rolls back 20270306100000_cod_remittance_line_settlements: the table of what each confirmed remittance cleared by line, its triggers and its
-- functions go (the entries of the books and the remittances are untouched).
-- WHAT IS LOST: nothing, because it REFUSES to run while a row exists: a row is the figure the books posted for a line, and the entries that later
-- remittances and write-offs posted depend on it; without it they would be replayed from the current rows (the legacy way) and could differ. The table is
-- append-only (it refuses DELETE and TRUNCATE). A person who really means to drop it moves the evidence out first and removes it on purpose (disabling the
-- triggers of the table, as the owner). With no row it is safe to run twice.
BEGIN;
DO $$
DECLARE
  held boolean;
BEGIN
  -- The table is named only inside a statement run when it exists: a plain reference would fail to resolve on the second run
  IF to_regclass('cod_remittance_line_settlements') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM cod_remittance_line_settlements)' INTO held;
    IF held THEN
      RAISE EXCEPTION 'a settlement of a line of a remittance exists: it is not dropped by a rollback';
    END IF;
  END IF;
END $$;
DROP TABLE IF EXISTS "cod_remittance_line_settlements";
DROP FUNCTION IF EXISTS check_cod_remittance_line_settlement();
DROP FUNCTION IF EXISTS forbid_cod_remittance_line_settlement_change();
COMMIT;
