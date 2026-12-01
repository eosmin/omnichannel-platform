-- Rolls back 20270328110000_dsr_no_delete: gives DELETE on the data subject requests back to the application and the worker roles, as the grant of
-- 20261024182905 left it (TRUNCATE was never granted, so it is not given back).
-- WHAT IS LOST: nothing. Only a privilege changes and no row is read or written, so there is nothing to refuse. Safe to run twice (a grant that is
-- already held changes nothing).
-- A table that is already gone (the rollbacks of the DSR migrations ran first) leaves nothing to grant.
-- ORDER: any order with the code: no code of the application deletes a request.
BEGIN;
DO $guard$
BEGIN
  IF to_regclass('public.data_subject_requests') IS NOT NULL THEN
    EXECUTE 'GRANT DELETE ON TABLE public.data_subject_requests TO platform_app, platform_worker';
  END IF;
END
$guard$;
COMMIT;
