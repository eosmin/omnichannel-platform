-- Four tables are written by one code path each, and the roles of the application hold more than that path needs, only because the blanket grant of
-- 20261024182905 covers every table and later tables inherit it. A bug or a wrong endpoint could change or erase rows with no brake in the database.
--   fiscal_deliveries: the only statement that changes a row is the hand delivery of the api (UPDATE stays for the application). Nothing deletes one
--     (the trigger refuses every DELETE already), and the worker lost UPDATE in 20270219100000.
--   retention_settings, return_reception_batches: written by INSERT and UPDATE only. Nothing deletes a row. The store removes its retention_settings by the
--     cascade of its foreign key, which runs as the owner of the table and needs no privilege of the caller; a store that holds a reception batch cannot be
--     deleted at all (the foreign key is RESTRICT), so no privilege is ever used to remove a batch. The worker keeps the INSERT and UPDATE it was granted on
--     these two tables, although no code of it writes them: that is left as it is on purpose and is noted in the plan.
--   webhook_deliveries: the worker inserts a delivery and the nightly retention sweep deletes the old ones. The application never writes the table (it reads
--     the log), and no code updates a row: a delivery is a record of what was sent.
-- TRUNCATE was never granted; it is revoked as well, so a later blanket grant does not bring it back.
-- Nothing is lost: only privileges change. The owner (the migrations and the suites) keeps its right.
REVOKE DELETE, TRUNCATE ON TABLE fiscal_deliveries FROM platform_app, platform_worker;
REVOKE DELETE, TRUNCATE ON TABLE retention_settings FROM platform_app, platform_worker;
REVOKE DELETE, TRUNCATE ON TABLE return_reception_batches FROM platform_app, platform_worker;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE webhook_deliveries FROM platform_app;
REVOKE UPDATE, TRUNCATE ON TABLE webhook_deliveries FROM platform_worker;
