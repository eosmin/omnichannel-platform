-- Rolls back 20270328130000_session_utc_dsr_lookups: the two lookups of the public data request flow go back to comparing against `now()` and the
-- roles of the application and of the replica go back to the zone the server gives them (the setting of the role is removed: a setting of `timezone` on those roles that existed before the migration was replaced by it and is NOT restored, so note it before rolling back).
-- WHAT IS LOST: nothing of data. With the zone of the session not in UTC, the lookups answer with the shift of the zone again (a token that died lives
-- longer in a zone behind UTC, and one alive is dead in a zone ahead of it): roll the code back FIRST, or the api and the worker, which check the
-- zone when they start, would keep failing to start on a session that is not in UTC.
-- It REFUSES to run (and changes nothing) when the body of one of the two functions is neither the one this migration left nor the one it replaced:
-- somebody changed it later, and putting the old text back would drop that change. The message names the function and the md5 of what it holds.
-- Safe to run twice (a function that already has the old body is left as it is, the setting of the role is removed again without harm).
BEGIN;
DO $guard$
DECLARE
  found record;
BEGIN
  FOR found IN
    SELECT p.proname AS name, md5(p.prosrc) AS hash
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN ('resolve_dsr_verification', 'resolve_dsr_export_download')
  LOOP
    IF found.hash NOT IN (
      CASE found.name
        WHEN 'resolve_dsr_verification' THEN '2d2797dea1d8a69a9a07406643c9d474'
        ELSE 'ee89e73a6db59c6264f1e6bfee6ae6f7' END,
      CASE found.name
        WHEN 'resolve_dsr_verification' THEN '5242a3034a719cbc9b573a1a79f8b917'
        ELSE 'dc43f623fbc394063dfb2d71d6df74b0' END
    ) THEN
      RAISE EXCEPTION 'the function % was changed after 20270328130000 (md5 of its body: %): decide that change before rolling back', found.name, found.hash;
    END IF;
  END LOOP;
END
$guard$;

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
      AND t.expires_at > now()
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
      AND t.expires_at > now()
      AND r.type IN ('access', 'portability')
      AND r.status = 'completed'
      AND r.result_key IS NOT NULL
      AND r.result_expires_at > now()
      AND r.store_id IS NOT NULL
    LIMIT 1
  $$;

DO $$
BEGIN
  EXECUTE format('ALTER ROLE platform_app IN DATABASE %I RESET timezone', current_database());
  EXECUTE format('ALTER ROLE platform_worker IN DATABASE %I RESET timezone', current_database());
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_replica_ro') THEN
    EXECUTE format('ALTER ROLE platform_replica_ro IN DATABASE %I RESET timezone', current_database());
  END IF;
END
$$;
COMMIT;
