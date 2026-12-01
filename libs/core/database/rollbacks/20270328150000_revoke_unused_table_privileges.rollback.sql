-- Rolls back 20270328150000_revoke_unused_table_privileges: gives back what the grant of 20261024182905 left (SELECT, INSERT, UPDATE and DELETE; TRUNCATE was
-- never granted, so it is not given back). The worker keeps no UPDATE on fiscal_deliveries (20270219100000 took it and this migration did not touch it).
-- WHAT IS LOST: nothing. Only privileges change and no row is read or written, so there is nothing to refuse. Safe to run twice (a grant that is
-- already held changes nothing).
-- A table that is already gone leaves nothing to grant.
-- ORDER: any order with the code: no code of the application uses the privileges that this migration took.
BEGIN;
DO $guard$
BEGIN
  IF to_regclass('public.fiscal_deliveries') IS NOT NULL THEN
    EXECUTE 'GRANT DELETE ON TABLE public.fiscal_deliveries TO platform_app, platform_worker';
  END IF;
  IF to_regclass('public.retention_settings') IS NOT NULL THEN
    EXECUTE 'GRANT DELETE ON TABLE public.retention_settings TO platform_app, platform_worker';
  END IF;
  IF to_regclass('public.return_reception_batches') IS NOT NULL THEN
    EXECUTE 'GRANT DELETE ON TABLE public.return_reception_batches TO platform_app, platform_worker';
  END IF;
  IF to_regclass('public.webhook_deliveries') IS NOT NULL THEN
    EXECUTE 'GRANT INSERT, UPDATE, DELETE ON TABLE public.webhook_deliveries TO platform_app';
    EXECUTE 'GRANT UPDATE ON TABLE public.webhook_deliveries TO platform_worker';
  END IF;
END
$guard$;
COMMIT;
