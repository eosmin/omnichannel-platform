-- Rolls back 20270324100000_exports_format_version: the column that says which version of its format a CSV of the worker was written in.
-- WHAT IS LOST: the version of each file. Every row is version 1 today (the history of each format has one entry), and a NULL is read as 1, so
-- nothing is lost while that holds. The script ABORTS when a row names a later version: from then on the column is the only place that says
-- which columns a file holds, and reading it as 1 would be wrong. Roll the code back first (the worker writes the column and the api reads it).
-- Safe to run twice: when the column is gone there is nothing to check.
BEGIN;
DO $$
DECLARE
  newer boolean;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('exports') AND attname = 'format_version' AND NOT attisdropped
  ) THEN
    -- Dynamic, so the statement is not planned when the column is already gone
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM exports WHERE format_version > 1)' INTO newer;
    IF newer THEN
      RAISE EXCEPTION 'exports.format_version holds a version above 1: rolling back would lose which columns those files have';
    END IF;
  END IF;
END
$$;
ALTER TABLE "exports" DROP COLUMN IF EXISTS "format_version";
COMMIT;
