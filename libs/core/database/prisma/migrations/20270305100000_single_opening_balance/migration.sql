-- One opening_balance entry per organization at a time (LED-R2-042; owner of the book, rule 12 decision of the debt PR).
-- Two openings double-count the starting balances and the journal is append-only, so the net is a trigger on the insert:
-- an opening entry is refused while the organization holds another one that nobody reversed. A wrong opening is taken back
-- with a reversal and entered again; the entries that already exist are not touched (a duplicate that was written before this
-- migration stays, and the accountant reverses it).
-- The service takes the row of finance_settings for update before it writes an entry, so two openings written at the same
-- time wait for each other and the second sees the first.
CREATE FUNCTION check_single_opening_balance() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  -- The service already serializes the entries of an organization; this lock makes the check hold for any other writer too
  PERFORM pg_advisory_xact_lock(hashtextextended('single_opening_balance:' || NEW.organization_id, 0));
  IF EXISTS (
    SELECT 1 FROM journal_entries o
    WHERE o.organization_id = NEW.organization_id
      AND o.type = 'opening_balance'
      AND NOT EXISTS (
        SELECT 1 FROM journal_entries r
        WHERE r.organization_id = o.organization_id AND r.reverses_entry_id = o.id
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
      AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.organization_id = o.organization_id AND r.reverses_entry_id = o.id)
    GROUP BY o.organization_id HAVING count(*) > 1
  ) d;
  IF duplicated > 0 THEN
    RAISE NOTICE 'single_opening_balance: % organization(s) hold more than one opening balance that was not reversed', duplicated;
  END IF;
END $$;
