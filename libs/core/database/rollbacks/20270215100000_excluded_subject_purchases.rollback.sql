-- GUARD: it REFUSES (RAISE EXCEPTION with the count) while rows exist that the rollback would lose or misread; a person decides about them first.
-- The paragraphs below say what is lost once a person has moved the evidence out on purpose: while the rows exist the script refuses and changes nothing.
-- Rolls back 20270215100000_excluded_subject_purchases: the purchases from excluded subjects and their concepts go with their tables, and so do
-- their triggers. Nothing else refers to them. Safe to run twice. WARNING: the sealed personal data of the sellers goes with the tables: in
-- production take a backup of both tables first.
BEGIN;
-- A guard that waits for a writer holds the locks it already took: every wait of this script (the guard and the DDL after it) gives up after 10 seconds (the whole script is one
-- transaction, so nothing is half done) and a person runs it again. Every guard of this family takes its locks in one fixed order (the table names in C order) so two of them never wait on each other.
SET LOCAL lock_timeout = '10s';
-- Refuses while a purchase from an excluded subject exists: it holds the sealed personal data of the seller and is legal evidence
DO $guard$
DECLARE
  purchases bigint := 0;
  lines bigint := 0;
BEGIN
  IF to_regclass('public.excluded_subject_purchase_lines') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.excluded_subject_purchase_lines IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT count(*) FROM public.excluded_subject_purchase_lines' INTO lines;
  END IF;
  IF to_regclass('public.excluded_subject_purchases') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.excluded_subject_purchases IN SHARE ROW EXCLUSIVE MODE';
    EXECUTE 'SELECT count(*) FROM public.excluded_subject_purchases' INTO purchases;
  END IF;
  IF purchases > 0 OR lines > 0 THEN
    RAISE EXCEPTION 'purchases from excluded subjects exist (% purchase(s), % line(s)): they are legal evidence and are not dropped by a rollback', purchases, lines;
  END IF;
END
$guard$;
DROP TABLE IF EXISTS "excluded_subject_purchase_lines";
DROP TABLE IF EXISTS "excluded_subject_purchases";
DROP FUNCTION IF EXISTS check_excluded_subject_purchase_total();
DROP FUNCTION IF EXISTS check_excluded_subject_purchase_lines_total();
DROP FUNCTION IF EXISTS fiscal_reseal_excluded_subject(text, text, bytea, bytea);
DROP FUNCTION IF EXISTS guard_excluded_subject_purchase();
DROP FUNCTION IF EXISTS forbid_excluded_subject_purchase_change();
COMMIT;
