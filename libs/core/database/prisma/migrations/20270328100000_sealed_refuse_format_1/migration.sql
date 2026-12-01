-- Step 7.3-S18, PR 4: the sealed columns that are bound to their rows refuse a value sealed without its data (format 1).
-- A column of the list holds only format 2 from here on, and the database says so itself: whoever can write to it cannot put a value that
-- carries no data in the tag (which is how a value of another row would pass for this one). `fiscal_reseal_shape_ok` is narrowed to format 2.
-- LEFT OUT ON PURPOSE (owner: the plan, Step 7.3-S18): `invitations.email_outbox` and `data_subject_requests.notify_to_encrypted`.
--
-- IT REFUSES TO RUN while ONE value of these columns is not format 2 (the DO block names the table, the column and the COUNT, never a value).
-- The order of a deploy is in the plan: the sweep (`SEALED_BINDING_ENABLED` on, in the build BEFORE this one) until the count is zero, and then
-- the build of this migration, with no older pod left that writes format 1.
-- Lock order: the tables in alphabetical order, the same in every statement; a lock that cannot be had in 5 seconds fails the migration (it can
-- be run again) instead of queueing writers behind it.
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

DO $format1$
DECLARE
  found bigint;
  evidence text := '';
BEGIN
  SELECT count(*) INTO found FROM public."carrier_connections" WHERE credentials IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(credentials) >= 1 THEN pg_catalog.get_byte(credentials, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'carrier_connections.credentials=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."carrier_connections" WHERE webhook_secret IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(webhook_secret) >= 1 THEN pg_catalog.get_byte(webhook_secret, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'carrier_connections.webhook_secret=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."channel_connections" WHERE credentials IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(credentials) >= 1 THEN pg_catalog.get_byte(credentials, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'channel_connections.credentials=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."customer_fiscal_data" WHERE data_encrypted IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(data_encrypted) >= 1 THEN pg_catalog.get_byte(data_encrypted, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'customer_fiscal_data.data_encrypted=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."data_subject_requests" WHERE result_password_sealed IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(result_password_sealed) >= 1 THEN pg_catalog.get_byte(result_password_sealed, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'data_subject_requests.result_password_sealed=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."data_subject_requests" WHERE seller_identity_proof_sealed IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(seller_identity_proof_sealed) >= 1 THEN pg_catalog.get_byte(seller_identity_proof_sealed, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'data_subject_requests.seller_identity_proof_sealed=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."excluded_subject_purchases" WHERE seller_erased_at IS NULL AND (seller_encrypted IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(seller_encrypted) >= 1 THEN pg_catalog.get_byte(seller_encrypted, 0) <> 2 ELSE true END) OR seller_encrypted IS NULL);
  IF found > 0 THEN evidence := evidence || 'excluded_subject_purchases.seller_encrypted=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."fiscal_contingencies" WHERE responsible_encrypted IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(responsible_encrypted) >= 1 THEN pg_catalog.get_byte(responsible_encrypted, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'fiscal_contingencies.responsible_encrypted=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."fiscal_documents" WHERE built_payload_encrypted IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(built_payload_encrypted) >= 1 THEN pg_catalog.get_byte(built_payload_encrypted, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'fiscal_documents.built_payload_encrypted=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."fiscal_documents" WHERE receiver_encrypted IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(receiver_encrypted) >= 1 THEN pg_catalog.get_byte(receiver_encrypted, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'fiscal_documents.receiver_encrypted=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."fiscal_documents" WHERE void_event_encrypted IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(void_event_encrypted) >= 1 THEN pg_catalog.get_byte(void_event_encrypted, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'fiscal_documents.void_event_encrypted=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."fiscal_issuers" WHERE credentials_encrypted IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(credentials_encrypted) >= 1 THEN pg_catalog.get_byte(credentials_encrypted, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'fiscal_issuers.credentials_encrypted=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."plugin_installations" WHERE command_secret IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(command_secret) >= 1 THEN pg_catalog.get_byte(command_secret, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'plugin_installations.command_secret=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."plugin_installations" WHERE command_secret_previous IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(command_secret_previous) >= 1 THEN pg_catalog.get_byte(command_secret_previous, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'plugin_installations.command_secret_previous=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."plugin_installations" WHERE webhook_secret IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(webhook_secret) >= 1 THEN pg_catalog.get_byte(webhook_secret, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'plugin_installations.webhook_secret=' || found || ' '; END IF;
  SELECT count(*) INTO found FROM public."webhooks" WHERE secret IS NOT NULL AND (CASE WHEN pg_catalog.octet_length(secret) >= 1 THEN pg_catalog.get_byte(secret, 0) <> 2 ELSE true END);
  IF found > 0 THEN evidence := evidence || 'webhooks.secret=' || found || ' '; END IF;
  IF evidence <> '' THEN
    RAISE EXCEPTION 'sealed values not in format 2 (bind them with the sweep first, count them again): %', evidence
      USING ERRCODE = 'check_violation';
  END IF;
END
$format1$;

CREATE OR REPLACE FUNCTION fiscal_reseal_shape_ok(p_sealed bytea) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_sealed IS NOT NULL AND pg_catalog.length(p_sealed) >= 29 AND pg_catalog.get_byte(p_sealed, 0) = 2 $$;

ALTER TABLE public."excluded_subject_purchases" DROP CONSTRAINT "chk_excluded_subject_purchases_seller";
ALTER TABLE public."excluded_subject_purchases" ADD CONSTRAINT "chk_excluded_subject_purchases_seller"
  CHECK (seller_erased_at IS NOT NULL OR fiscal_reseal_shape_ok(seller_encrypted)) NOT VALID;
ALTER TABLE public."excluded_subject_purchases" VALIDATE CONSTRAINT "chk_excluded_subject_purchases_seller";

ALTER TABLE public."carrier_connections" ADD CONSTRAINT "chk_carrier_connections_credentials_bound"
  CHECK (credentials IS NULL OR (CASE WHEN pg_catalog.octet_length(credentials) >= 1 THEN pg_catalog.get_byte(credentials, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."carrier_connections" VALIDATE CONSTRAINT "chk_carrier_connections_credentials_bound";
ALTER TABLE public."carrier_connections" ADD CONSTRAINT "chk_carrier_connections_webhook_secret_bound"
  CHECK (webhook_secret IS NULL OR (CASE WHEN pg_catalog.octet_length(webhook_secret) >= 1 THEN pg_catalog.get_byte(webhook_secret, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."carrier_connections" VALIDATE CONSTRAINT "chk_carrier_connections_webhook_secret_bound";
ALTER TABLE public."channel_connections" ADD CONSTRAINT "chk_channel_connections_credentials_bound"
  CHECK (CASE WHEN pg_catalog.octet_length(credentials) >= 1 THEN pg_catalog.get_byte(credentials, 0) = 2 ELSE false END) NOT VALID;
ALTER TABLE public."channel_connections" VALIDATE CONSTRAINT "chk_channel_connections_credentials_bound";
ALTER TABLE public."customer_fiscal_data" ADD CONSTRAINT "chk_customer_fiscal_data_data_encrypted_bound"
  CHECK (CASE WHEN pg_catalog.octet_length(data_encrypted) >= 1 THEN pg_catalog.get_byte(data_encrypted, 0) = 2 ELSE false END) NOT VALID;
ALTER TABLE public."customer_fiscal_data" VALIDATE CONSTRAINT "chk_customer_fiscal_data_data_encrypted_bound";
ALTER TABLE public."data_subject_requests" ADD CONSTRAINT "chk_data_subject_requests_result_password_sealed_bound"
  CHECK (result_password_sealed IS NULL OR (CASE WHEN pg_catalog.octet_length(result_password_sealed) >= 1 THEN pg_catalog.get_byte(result_password_sealed, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."data_subject_requests" VALIDATE CONSTRAINT "chk_data_subject_requests_result_password_sealed_bound";
ALTER TABLE public."data_subject_requests" ADD CONSTRAINT "chk_data_subject_requests_seller_identity_proof_sealed_bound"
  CHECK (seller_identity_proof_sealed IS NULL OR (CASE WHEN pg_catalog.octet_length(seller_identity_proof_sealed) >= 1 THEN pg_catalog.get_byte(seller_identity_proof_sealed, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."data_subject_requests" VALIDATE CONSTRAINT "chk_data_subject_requests_seller_identity_proof_sealed_bound";
ALTER TABLE public."fiscal_contingencies" ADD CONSTRAINT "chk_fiscal_contingencies_responsible_encrypted_bound"
  CHECK (responsible_encrypted IS NULL OR (CASE WHEN pg_catalog.octet_length(responsible_encrypted) >= 1 THEN pg_catalog.get_byte(responsible_encrypted, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."fiscal_contingencies" VALIDATE CONSTRAINT "chk_fiscal_contingencies_responsible_encrypted_bound";
ALTER TABLE public."fiscal_documents" ADD CONSTRAINT "chk_fiscal_documents_built_payload_encrypted_bound"
  CHECK (built_payload_encrypted IS NULL OR (CASE WHEN pg_catalog.octet_length(built_payload_encrypted) >= 1 THEN pg_catalog.get_byte(built_payload_encrypted, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."fiscal_documents" VALIDATE CONSTRAINT "chk_fiscal_documents_built_payload_encrypted_bound";
ALTER TABLE public."fiscal_documents" ADD CONSTRAINT "chk_fiscal_documents_receiver_encrypted_bound"
  CHECK (CASE WHEN pg_catalog.octet_length(receiver_encrypted) >= 1 THEN pg_catalog.get_byte(receiver_encrypted, 0) = 2 ELSE false END) NOT VALID;
ALTER TABLE public."fiscal_documents" VALIDATE CONSTRAINT "chk_fiscal_documents_receiver_encrypted_bound";
ALTER TABLE public."fiscal_documents" ADD CONSTRAINT "chk_fiscal_documents_void_event_encrypted_bound"
  CHECK (void_event_encrypted IS NULL OR (CASE WHEN pg_catalog.octet_length(void_event_encrypted) >= 1 THEN pg_catalog.get_byte(void_event_encrypted, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."fiscal_documents" VALIDATE CONSTRAINT "chk_fiscal_documents_void_event_encrypted_bound";
ALTER TABLE public."fiscal_issuers" ADD CONSTRAINT "chk_fiscal_issuers_credentials_encrypted_bound"
  CHECK (credentials_encrypted IS NULL OR (CASE WHEN pg_catalog.octet_length(credentials_encrypted) >= 1 THEN pg_catalog.get_byte(credentials_encrypted, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."fiscal_issuers" VALIDATE CONSTRAINT "chk_fiscal_issuers_credentials_encrypted_bound";
ALTER TABLE public."plugin_installations" ADD CONSTRAINT "chk_plugin_installations_command_secret_bound"
  CHECK (command_secret IS NULL OR (CASE WHEN pg_catalog.octet_length(command_secret) >= 1 THEN pg_catalog.get_byte(command_secret, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."plugin_installations" VALIDATE CONSTRAINT "chk_plugin_installations_command_secret_bound";
ALTER TABLE public."plugin_installations" ADD CONSTRAINT "chk_plugin_installations_command_secret_previous_bound"
  CHECK (command_secret_previous IS NULL OR (CASE WHEN pg_catalog.octet_length(command_secret_previous) >= 1 THEN pg_catalog.get_byte(command_secret_previous, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."plugin_installations" VALIDATE CONSTRAINT "chk_plugin_installations_command_secret_previous_bound";
ALTER TABLE public."plugin_installations" ADD CONSTRAINT "chk_plugin_installations_webhook_secret_bound"
  CHECK (webhook_secret IS NULL OR (CASE WHEN pg_catalog.octet_length(webhook_secret) >= 1 THEN pg_catalog.get_byte(webhook_secret, 0) = 2 ELSE false END)) NOT VALID;
ALTER TABLE public."plugin_installations" VALIDATE CONSTRAINT "chk_plugin_installations_webhook_secret_bound";
ALTER TABLE public."webhooks" ADD CONSTRAINT "chk_webhooks_secret_bound"
  CHECK (CASE WHEN pg_catalog.octet_length(secret) >= 1 THEN pg_catalog.get_byte(secret, 0) = 2 ELSE false END) NOT VALID;
ALTER TABLE public."webhooks" VALIDATE CONSTRAINT "chk_webhooks_secret_bound";

COMMIT;
