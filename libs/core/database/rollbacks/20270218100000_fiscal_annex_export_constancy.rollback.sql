-- GUARD: it REFUSES (RAISE EXCEPTION with the count) while rows exist that the rollback would lose or misread; a person decides about them first.
-- The paragraphs below say what is lost once a person has moved the evidence out on purpose: while the rows exist the script refuses and changes nothing.
-- Rolls back 20270218100000_fiscal_annex_export_constancy: the constancia of the exported annexes goes with its tables, its triggers and its
-- function (the documents and the receipts are untouched). It keeps no data the rest of the platform reads: the audit rows of the exports stay.
-- Safe to run twice. A table of the append-only kind refuses DELETE and TRUNCATE, never DROP.
BEGIN;
-- A guard that waits for a writer holds the locks it already took: every wait of this script (the guard and the DDL after it) gives up after 10 seconds (the whole script is one
-- transaction, so nothing is half done) and a person runs it again. Every guard of this family takes its locks in one fixed order (the table names in C order) so two of them never wait on each other.
SET LOCAL lock_timeout = '10s';
-- Refuses while a constancia of an exported annex exists: it is issued once a month and cannot be made again identical
DO $guard$
DECLARE
  exports bigint := 0;
  items bigint := 0;
BEGIN
  IF to_regclass('public.fiscal_annex_export_items') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.fiscal_annex_export_items IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT count(*) FROM public.fiscal_annex_export_items' INTO items;
  END IF;
  IF to_regclass('public.fiscal_annex_exports') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.fiscal_annex_exports IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT count(*) FROM public.fiscal_annex_exports' INTO exports;
  END IF;
  IF exports > 0 OR items > 0 THEN
    RAISE EXCEPTION 'the constancia of exported annexes exists (% export(s), % item(s)): it is legal evidence and is not dropped by a rollback', exports, items;
  END IF;
END
$guard$;
DROP TABLE IF EXISTS "fiscal_annex_export_items";
DROP TABLE IF EXISTS "fiscal_annex_exports";
DROP FUNCTION IF EXISTS forbid_fiscal_annex_export_change();
COMMIT;
