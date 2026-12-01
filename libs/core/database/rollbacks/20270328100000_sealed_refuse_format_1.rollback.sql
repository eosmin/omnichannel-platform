-- Rolls back 20270328100000_sealed_refuse_format_1: the CHECK of each bound column goes and `fiscal_reseal_shape_ok` accepts format 1 and 2 again.
-- WHAT IS LOST: nothing. It touches no data and it is safe to run twice (DROP ... IF EXISTS, CREATE OR REPLACE). Format 2 stays valid under the
-- old rule. The columns keep what is in them; a build before PR 4 opens format 2 values (it has done since S17).
-- ORDER: roll the code back first (the readers of PR 4 refuse format 1, and the build before accepted it), then this script.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public."carrier_connections" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public."channel_connections" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public."customer_fiscal_data" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public."data_subject_requests" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public."excluded_subject_purchases" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public."fiscal_contingencies" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public."fiscal_documents" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public."fiscal_issuers" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public."plugin_installations" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public."webhooks" IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE public."carrier_connections" DROP CONSTRAINT IF EXISTS "chk_carrier_connections_credentials_bound";
ALTER TABLE public."carrier_connections" DROP CONSTRAINT IF EXISTS "chk_carrier_connections_webhook_secret_bound";
ALTER TABLE public."channel_connections" DROP CONSTRAINT IF EXISTS "chk_channel_connections_credentials_bound";
ALTER TABLE public."customer_fiscal_data" DROP CONSTRAINT IF EXISTS "chk_customer_fiscal_data_data_encrypted_bound";
ALTER TABLE public."data_subject_requests" DROP CONSTRAINT IF EXISTS "chk_data_subject_requests_result_password_sealed_bound";
ALTER TABLE public."data_subject_requests" DROP CONSTRAINT IF EXISTS "chk_data_subject_requests_seller_identity_proof_sealed_bound";
ALTER TABLE public."fiscal_contingencies" DROP CONSTRAINT IF EXISTS "chk_fiscal_contingencies_responsible_encrypted_bound";
ALTER TABLE public."fiscal_documents" DROP CONSTRAINT IF EXISTS "chk_fiscal_documents_built_payload_encrypted_bound";
ALTER TABLE public."fiscal_documents" DROP CONSTRAINT IF EXISTS "chk_fiscal_documents_receiver_encrypted_bound";
ALTER TABLE public."fiscal_documents" DROP CONSTRAINT IF EXISTS "chk_fiscal_documents_void_event_encrypted_bound";
ALTER TABLE public."fiscal_issuers" DROP CONSTRAINT IF EXISTS "chk_fiscal_issuers_credentials_encrypted_bound";
ALTER TABLE public."plugin_installations" DROP CONSTRAINT IF EXISTS "chk_plugin_installations_command_secret_bound";
ALTER TABLE public."plugin_installations" DROP CONSTRAINT IF EXISTS "chk_plugin_installations_command_secret_previous_bound";
ALTER TABLE public."plugin_installations" DROP CONSTRAINT IF EXISTS "chk_plugin_installations_webhook_secret_bound";
ALTER TABLE public."webhooks" DROP CONSTRAINT IF EXISTS "chk_webhooks_secret_bound";

CREATE OR REPLACE FUNCTION fiscal_reseal_shape_ok(p_sealed bytea) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_sealed IS NOT NULL AND pg_catalog.length(p_sealed) >= 29 AND pg_catalog.get_byte(p_sealed, 0) IN (1, 2) $$;
COMMIT;
