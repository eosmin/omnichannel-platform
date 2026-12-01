-- The columns of time are `timestamp without time zone` and Prisma writes every instant in UTC. A comparison with `now()` (a timestamptz) reads such a
-- column as the wall clock of the SESSION, so on a session that is not in UTC a token that died an hour ago in El Salvador (UTC-6) lived five hours
-- more, and in Tokyo (UTC+9) a live one was dead. Two changes, so the answer does not depend on the server or on how a connection is set up:
--  * The sessions of the roles of the application (and of the read replica) open in UTC. Set on the role and not with SET on the connection, for the reason of
--    20261113120000 (through PgBouncer in transaction mode a session setting leaks to other clients), and only for this database. The api and the
--    worker check it when they start (PrismaService) and refuse to start with another zone, naming the fix. The migrator needs the same privilege
--    on the roles as in 20261113120000 (a superuser, or CREATEROLE with the ADMIN option on them), and the name of the database is read, not written.
--  * The two lookups of the public data request flow compare against `now() AT TIME ZONE 'UTC'`, so they answer right on a session in any zone
--    (a suite, a script, a person with psql). Same bodies as before in everything else.
DO $$
BEGIN
  EXECUTE format('ALTER ROLE platform_app IN DATABASE %I SET timezone = %L', current_database(), 'UTC');
  EXECUTE format('ALTER ROLE platform_worker IN DATABASE %I SET timezone = %L', current_database(), 'UTC');
  -- The role of the read replica is checked at the start too (PrismaService), so it gets the same setting when it exists in this server
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_replica_ro') THEN
    EXECUTE format('ALTER ROLE platform_replica_ro IN DATABASE %I SET timezone = %L', current_database(), 'UTC');
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION resolve_dsr_verification(p_token_hash text)
  RETURNS TABLE (id text, store_id text, organization_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT r.id, r.store_id, r.organization_id
    FROM verification_tokens t
    JOIN data_subject_requests r ON r.id = t.subject
    WHERE t.token_hash = p_token_hash
      AND t.type = 'dsr_verification'
      AND t.used_at IS NULL
      AND t.expires_at > (now() AT TIME ZONE 'UTC')
      AND r.status = 'pending_verification'
      AND r.store_id IS NOT NULL
    LIMIT 1
  $$;

CREATE OR REPLACE FUNCTION resolve_dsr_export_download(p_token_hash text)
  RETURNS TABLE (id text, store_id text, organization_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT r.id, r.store_id, r.organization_id
    FROM verification_tokens t
    JOIN data_subject_requests r ON r.id = t.subject
    WHERE t.token_hash = p_token_hash
      AND t.type = 'dsr_export_download'
      AND t.used_at IS NULL
      AND t.expires_at > (now() AT TIME ZONE 'UTC')
      AND r.type IN ('access', 'portability')
      AND r.status = 'completed'
      AND r.result_key IS NOT NULL
      AND r.result_expires_at > (now() AT TIME ZONE 'UTC')
      AND r.store_id IS NOT NULL
    LIMIT 1
  $$;
