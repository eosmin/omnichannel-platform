-- One opening_balance entry per organization at a time (LED-R2-042; owner: Step 7.3; rule 12 decision of the debt PR).
-- Two openings double-count the starting balances and the journal is append-only, so the net is a trigger on the insert:
-- an opening entry is refused while the organization holds another one that nobody reversed. A wrong opening is taken back
-- with a reversal and entered again; the entries that already exist are not touched (a duplicate that was written before this
-- migration stays, and the accountant reverses it).
CREATE FUNCTION check_single_opening_balance() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  -- No lock of its own, and none is needed: two writers of an organization do not get here together. The service holds the row of
  -- finance_settings for update; a writer that does not waits, in check_journal_entry_insert (which runs before this one), for the share
  -- lock on that row, which the first entry holds as long as it is open because its trigger moved the head; when the first commits, the
  -- second finds the head moved and is refused for its number, and never reaches this check with the first one still invisible.
  IF EXISTS (
    SELECT 1 FROM journal_entries o
    WHERE o.organization_id = NEW.organization_id
      AND o.type = 'opening_balance'
      -- Reversed means a reversal of it that nobody reversed in turn (the service never reverses a reversal; this keeps the net
      -- standing for a writer that does)
      AND NOT EXISTS (
        SELECT 1 FROM journal_entries r
        WHERE r.organization_id = o.organization_id AND r.reverses_entry_id = o.id
          AND NOT EXISTS (
            SELECT 1 FROM journal_entries r2
            WHERE r2.organization_id = o.organization_id AND r2.reverses_entry_id = r.id
          )
      )
  ) THEN
    RAISE EXCEPTION 'FINANCE_OPENING_BALANCE_EXISTS: the organization holds an opening balance that was not reversed';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_journal_entries_single_opening BEFORE INSERT ON journal_entries
  FOR EACH ROW WHEN (NEW.type = 'opening_balance') EXECUTE FUNCTION check_single_opening_balance();

-- Organizations that already hold more than one opening nobody reversed keep them (the rule looks only at new entries); they are
-- said here so that whoever migrates knows the accountant has to reverse the extra ones before another opening is entered
DO $$
DECLARE
  duplicated integer;
BEGIN
  SELECT count(*) INTO duplicated FROM (
    SELECT o.organization_id FROM journal_entries o
    WHERE o.type = 'opening_balance'
      AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.organization_id = o.organization_id AND r.reverses_entry_id = o.id
        AND NOT EXISTS (SELECT 1 FROM journal_entries r2 WHERE r2.organization_id = o.organization_id AND r2.reverses_entry_id = r.id))
    GROUP BY o.organization_id HAVING count(*) > 1
  ) d;
  IF duplicated > 0 THEN
    RAISE NOTICE 'single_opening_balance: % organization(s) hold more than one opening balance that was not reversed', duplicated;
  END IF;
END $$;
