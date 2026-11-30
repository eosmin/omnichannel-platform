-- Q7 PR-C: the version of the CSV format a file of the worker was written in.
-- The CSVs of the worker (orders, customers, conversations, audit log) go to the bucket and are downloaded by a signed URL, so no header of
-- an answer of ours can tell the reader which version of the columns it holds; the row of the export does.
--  * `exports.format_version`: written by the worker in the same update that turns the row `ready`, with the version in force in the code
--    that wrote the file. NULL = not written yet, a file made before this column (read as version 1: the history of each format starts at
--    1 with the columns those files have) or a kind with no CSV format (a ZIP, a report). Nothing is written by this migration.
-- Rollback: rollbacks/20270324100000_exports_format_version.rollback.sql.
ALTER TABLE "exports" ADD COLUMN IF NOT EXISTS "format_version" INTEGER;
