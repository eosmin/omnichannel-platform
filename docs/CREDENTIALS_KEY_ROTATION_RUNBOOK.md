# Runbook: rotating `CREDENTIALS_ENCRYPTION_KEY` (owner only)

This is run by the OWNER. No session, no CI job and no file of the repository ever holds a key: the repository is public. The owner
generates the new key, keeps the old one until the check at the end passes, and removes it afterwards. Design: Step 7.3-S11b-1 of
`IMPLEMENTATION_PLAN.md` (Step 7.3-S11b for the fiscal values, Step 7.3-S11c for everything else); the cipher is `libs/core/crypto` (`CredentialCipher.openRotating`), the jobs are `FiscalResealService` and `CredentialsResealService`.

## What the re-seal covers

Two jobs, both run only while `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` is set (without it they read nothing and queue nothing). Every sealed
column of the schema is in one of the two, or is declared in `sealed-columns.spec.ts` as holding nothing sealed (that spec fails when a new
`Bytes` column is added without a decision).

**Fiscal re-seal** (`FiscalResealService`, once a night per organization: inside the nightly books job `RECONCILE_FINANCE`, 04:30 UTC, for an
organization with books set up, and inside `RESEAL_CREDENTIALS`, 04:45 UTC, for one without them):

| Column | Re-sealed |
| --- | --- |
| `fiscal_documents.receiver_encrypted`, `built_payload_encrypted` | yes (live, accepted and voided, through the function the guard recognises) |
| `fiscal_documents.void_event_encrypted` (the signed event of an invalidation) | yes (voided documents only, through `fiscal_reseal_void_event`) |
| `excluded_subject_purchases.seller_encrypted` (the document number and the name of the seller of a purchase from an excluded subject) | yes (through `fiscal_reseal_excluded_subject`) |
| `customer_fiscal_data.data_encrypted` | yes |
| `fiscal_issuers.credentials_encrypted` | yes |
| `fiscal_contingencies.responsible_encrypted` | yes |

**Credentials re-seal** (`CredentialsResealService`, Step 7.3-S11c; its own job `RESEAL_CREDENTIALS`, 04:45 UTC daily, **one job for EVERY
organization, with books or without them**):

| Column (sealed column = target id in the log) | Re-sealed |
| --- | --- |
| `channel_connections.credentials` (`connection-credentials`) | yes |
| `carrier_connections.credentials` (`carrier-credentials`), `carrier_connections.webhook_secret` (`carrier-webhook-secret`) | yes |
| `webhooks.secret` (`webhook-secret`) | yes |
| `plugin_installations.webhook_secret`, `command_secret`, `command_secret_previous` (`plugin-webhook-secret`, `plugin-command-secret`, `plugin-command-secret-previous`) | yes |
| `invitations.email_outbox` (`invitation-outbox`; bound to its invitation and store) | yes (it lives hours; if it was left sealed with the old key the invitation shows as not sent) |
| `data_subject_requests.notify_to_encrypted` (`dsr-notify-address`; text, not JSON) | yes |
| `data_subject_requests.result_password_sealed` (`dsr-export-password`; text, bound to its request) | yes (the password of the encrypted ZIP of a data export; it lives as long as the file, `DSR_EXPORT_LINK_DAYS` days. A password that opens with neither key leaves the download refused with the uniform answer and the export has to be made again) |

While both keys are set every reader of these values opens with either key (`openRotating`), so nothing stops working during the window, and
everything that is written is sealed with the new key.

**Short-lived values that are NOT re-sealed, on purpose (they expire; nothing is lost):**

| Value | Where | Longest life | What the user sees if the key is rotated while it exists |
| --- | --- | --- | --- |
| Session of a channel login (the user token of the OAuth flow) | Redis, `ChannelOAuthLimits.SESSION_TTL_SECONDS` | 15 minutes | Nothing while both keys are set (it opens with the previous one). After the previous key is retired a session older than the rotation cannot exist (15 minutes): the person starts the connection again |
| Mail job of a data request (sealed by `sealMailJob`) | Redis, queue `email` | Until sent or given up (about 32 minutes of retries) | Nothing while both keys are set (it opens with the previous one). A job older than the rotation, after the previous key is retired, is refused with fixed text and its request is marked `mail_failed`: the reviewer reaches the person |
| OAuth `state` | Redis, `STATE_TTL_SECONDS` | 10 minutes | It holds no sealed value |
| The payload of a public data request intake (the job in the queue) | BullMQ job, removed when processed | minutes | Opens with either key while both are set; a job that cannot open is dropped without a retry (as for any damaged job) and the person asks again |

**Values derived from the key.** None. `CREDENTIALS_ENCRYPTION_KEY` is used only to seal and open (AES-256-GCM); it feeds no hash, no HMAC
signature, no blind index and no fingerprint. The hash keys are their own: the keys of the data subject request hashes derive from
`JWT_SECRET`, `CONSENT_HASH_KEY` and `UNSUBSCRIBE_TOKEN_KEY` (the signature of the unsubscribe link) are their own, tokens are plain SHA-256 of a random value. A rotation of `CREDENTIALS_ENCRYPTION_KEY` therefore
invalidates nothing derived. (Rotating `JWT_SECRET`, `CONSENT_HASH_KEY` or `UNSUBSCRIBE_TOKEN_KEY` is another procedure, not covered here. To rotate `UNSUBSCRIBE_TOKEN_KEY` once unsubscribe links are being sent: set the NEW value in `UNSUBSCRIBE_TOKEN_KEY` and move the OLD value to `UNSUBSCRIBE_TOKEN_KEY_PREVIOUS` in the same deploy of the api and the worker. The previous key only VERIFIES (links already in a mailbox keep working) and never signs; new emails carry links under the new key. Remove `UNSUBSCRIBE_TOKEN_KEY_PREVIOUS` when the old links are no longer worth keeping (the links do not expire, so that is the owner's call). Where `UNSUBSCRIBE_TOKEN_KEY` is not set (a laptop, a test run) the signing key is derived from `JWT_SECRET`, so rotating `JWT_SECRET` ends every link already sent and cannot be covered by the previous key: a deployed environment always sets its own key, which is why it is required there. The env refuses a previous key equal to the current one or to another secret of the platform, and never prints the value; see part 2 of B6b-3b2b in `IMPLEMENTATION_PLAN.md`, Step 3.5 review debts.)

**The index of the seller of a purchase from an excluded subject (`SELLER_INDEX_KEY`).** `excluded_subject_purchases.seller_document_hash` is a keyed
hash of the seller's document, made with `SELLER_INDEX_KEY` (its own key, required in a deployed environment; never `CREDENTIALS_ENCRYPTION_KEY`, so
the rotation described here does not touch it). Each stored value names its key (`<id>:<hex>`, the id is derived from the key). To rotate it: set the
NEW value in the api and the worker in one deploy. Nothing else is needed: the nightly sweep of the worker (`JobNames.SELLER_INDEX_SWEEP`) opens
the sealed seller of each row whose hash is missing or names another key and makes it again under the new one (compare-and-swap, one short unit per
row, a page per run). Until it has finished, the requests for a seller's data are REFUSED with `seller_index_incomplete` (a partial index would find
a person's rows in part and say nothing), and the number of rows still to do is a count by the name of the key, with nothing opened. Losing the key
with no replacement is the same as rotating it: the sealed seller opens with the key of the credentials, so the sweep makes every hash again under the new
key and no data is lost while `CREDENTIALS_ENCRYPTION_KEY` is sound (the requests are refused with `seller_index_incomplete` until it has finished). Rotating
`JWT_SECRET` where `SELLER_INDEX_KEY` is not set is the same event (the derived key changes), which is why a deployed environment is refused without
its own key.

**Never sealed with this key:** the secrets that the plugins hold and the carriers hold on their side; the keys of the fiscal provider
kept in the environment.

## What the owner provides

- The NEW key: `openssl rand -hex 32` (64 hex characters). It goes to the secret store of the deployment, never to a chat, a ticket or a file
  of the repository.
- The OLD key, kept where it already is until step 6.

## Steps (each has a check; do not go on until it passes)

1. **Back up.** A backup of the database, restored once somewhere else. **Rehearse the whole rotation (steps 2 to 5) on that restored copy first**, with its own api and worker, before doing it in production. The re-seal never deletes a value, but the backup is the way back.
2. **Set both keys on the api AND the worker, together.** `CREDENTIALS_ENCRYPTION_KEY` = the new key and
   `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` = the old key. Restart both. Check: the processes start (they refuse to start when the previous key
   equals the current one, is the placeholder, or is not 64 hex characters). While both are set, the fiscal values open with either key and
   everything that is written is sealed with the new one.
3. **Keep the logs.** Keep the worker logs (level info) of both jobs, by organization, until step 6 is done: they are the evidence of the
   comparison of ids in step 5. Do not let them rotate away before that.
3b. **Wait for the nightly runs:** the fiscal one (04:30 UTC, `RECONCILE_FINANCE`, organizations with books) and the credentials one (04:45 UTC,
   `RESEAL_CREDENTIALS`, every organization, and the fiscal values of those with no books). Check in the worker log, per organization, with
   `resealed`, `failed` and `truncated`: `the fiscal values were checked for the previous key` and `the sealed credentials were checked for the
   previous key`.
4. **Read the failures.** A job that fails with `fiscal values were not sealed again or masked`, `sealed values were not sealed again` or, when both
   steps of one job failed, `the re-seal of the credentials and of the fiscal values failed`, names its cause by code in the log
   (`a sealed fiscal value was not sealed again` or `a sealed value was not sealed again`, with `failure`, `what` and the ids of the row, never a value):
   - Both jobs log the same codes; the credentials job names the column in `what` (a target id from the table above).
   - `key_mismatch`: opens with neither key. A wrong previous key, or a row that was altered. The row is LEFT AS IT WAS (nothing is lost).
     Do not remove the previous key. Find the row by its id and restore it from the backup if it is damaged.
   - `row_damaged`: the bytes are not a sealed value. Same: left as it was.
   - `key_missing`: the key of the process is not 32 bytes.
   - `reseal_mismatch`: the value opened but the one sealed again did not open to the same content; nothing was written. A defect of
     the job, not of the data: do not retire the previous key, report it.
   - `write_failed`: the value opened but the database refused the write (the log has the error name): not a damaged row. Look at the
     database, not at the backup.
5. **Check the end.** Two runs in a row (two nights) of EACH job where every organization logs `resealed: 0`, `conflicts: 0`, `failed: {}` and `truncated: false`.
   A `conflict` means a person changed the row while the job ran: the row was left alone and is picked up the next night, so keep waiting.
   **`truncated: true` means the run stopped at a cap with rows left: the previous key is NOT retired** (it is only in the info log, the job does not
   fail for it).
   `resealed: 0` means every value already opens with the new key. Also look at the audit trail: `fiscal.value_resealed` and
   `credentials.value_resealed` have one entry per value sealed again (kind or column, and row id, never content).
   **Condition, a risk of LOSING DATA:** every organization that holds a sealed value must appear in the log of the last run of the job that
   covers it. Ask for the IDs (never a count: a count cannot tell a missing organization from an extra one) and take away the organizations
   that appear in the log. **The difference must be an EMPTY LIST**; any organization left over blocks step 6.
   - Credentials job: it queues EVERY organization, so the list to compare is simply all of them:
     ```sql
     SELECT id FROM organizations;
     ```
     (and the log of `RESEAL_CREDENTIALS` of the last night must name each id).
   - Fiscal re-seal: its line comes from `RECONCILE_FINANCE` (organizations with books) or from `RESEAL_CREDENTIALS` (without them), so look in
     both logs. List the organizations that hold a fiscal value, books or not:
     ```sql
     SELECT organization_id FROM fiscal_documents
     UNION SELECT organization_id FROM fiscal_issuers
     UNION SELECT organization_id FROM fiscal_contingencies
     UNION SELECT s.organization_id FROM customer_fiscal_data c JOIN stores s ON s.id = c.store_id;
     ```
   Run them **as the owner role (the one of the migrations)**: the tables have row-level security, and with the role of the api and no
   context the query returns 0 rows, which reads as "all well". Compare each list with the organization ids of the log (`EXCEPT`, or a diff
   of the two lists).
   Finally, prove that nothing is left sealed with the old key, as the owner, with the previous key still set: the log of both jobs of the
   last night says `resealed: 0`, and `current` equals the number of values (`scanned`).
6. **Retire the old key.** Only after BOTH step 5 and an exit 0 of `pnpm sealed:sweep -- --all --apply --rotate` (see "Running the sweeps now"). Then remove `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` from the api and the worker and restart. Check: the fiscal screens
   still open a document, a receiver and the issuer's credentials, and a channel, a carrier connection, a webhook delivery (test event) and a
   plugin command still work. Only now destroy the old key. Keep the backup of step 1 until then.

## Way back

**Read this before swapping:** once the old key is current and the new one is previous, both jobs are enabled again and, the next night, seal
every value back with the old key. Decide the way back, then remove `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` (or wait for the jobs to finish) and
restart step 5 from the beginning with whichever key you keep.

Before step 6: put the old key back as `CREDENTIALS_ENCRYPTION_KEY` and the new one as `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` (the values
sealed again open with the previous key, the rest with the current one). After step 6 with the old key destroyed there is no way back
except the backup.

## Limits to know

- The owner of the function `fiscal_reseal_document` (the role of the migrations) also passes the door if it sets the setting by hand: the
  same level of power as being able to disable the trigger. The door is closed to `platform_app` and `platform_worker`.

- An organization that sets up its books after the 04:30 UTC enqueue and before its sweep job (04:45 or 05:15 UTC) is processed is not swept for
  fiscal values that night: the books job did not queue it, and the sweep job leaves it to the books job. The next night has it; two clean nights
  (step 5) cover this.
- The credentials job seals again at most `CredentialsReseal.MAX_VALUES_PER_TARGET` values of each column per organization and night, the fiscal
  one at most `FiscalReseal.MAX_VALUES_PER_KIND` values of each kind (the values already
  current are only skipped and do not count): a larger organization takes more than one night, and `truncated: true` says the run stopped
  at the cap. Never retire the previous key while `truncated` is true.
- The guard of a decided fiscal document (and of a reported contingency) is not relaxed for anything but this job: only the functions
  `fiscal_reseal_document`, `fiscal_reseal_void_event`, `fiscal_reseal_excluded_subject` and `fiscal_reseal_contingency` (the worker role alone) can swap the sealed columns, and only for the same content (the job checks that the new value opens to the same text before it
  writes).
- The credentials job writes through plain updates guarded by the old bytes (compare-and-swap) and the context of the organization: the
  tables it touches have no guard like the fiscal one, so it needs no function of the migrator and opens no door. A row changed by a person
  during the run is a `conflict` (counted, left alone, picked up the next night). It does bump `updated_at` of the row it seals again.
- A value that was never sealed with the platform key (a test row, a value written by hand) is `row_damaged` or `key_mismatch`: it is left as
  it is and blocks step 6 until somebody decides about it.
- The same nightly run also calculates the masked receiver of the documents that have none yet (`masked` in the report) with the CURRENT
  key alone, never the previous one, and through the function `fiscal_mask_document` (the third function the guard admits, worker only).
  A document whose receiver opens with neither key keeps no mask and is counted in `failed`; it is not an extra step of the rotation, and
  the screens open that row as before. The three columns it writes are in the clear by design: a letter and fill for the name, fill and
  four digits for the tax id (and only when it has nine or more digits).

## Binding the sealed values to their rows (Step 7.3-S18, owner only)

A sealed value can carry, in its authentication tag, the table column, the tenant and the row it belongs to (the "associated data"). A value
copied to another row, another store or another column then does not open. The binding is done in steps, one column at a time; this section is
the procedure for the ones that exist. Today: the secret of the webhooks of a store, the credentials of the connections of the channels and the
token of the session of the login with a provider, the credentials and the webhook secret of the connections of the carriers, the secrets of the
installations of the plugins (the one that signs what is sent to them and the one that signs the commands to a remote channel, with the previous
one) and the job that the public form of the data requests queues, the tax data of the customers and the credentials of the issuer (the next PRs of the step add the address of the closing mail of a request and
the other fiscal values).

**One switch.** `SEALED_BINDING_ENABLED` (env of the api AND of the worker; `false` by default everywhere; it was called
`SEALED_BINDING_SWEEP_ENABLED` in the first PR of the step, which nobody had deployed: a deployment that has the old name in its secrets must replace it, the old one is ignored and reads as off). **Before PR 4 of the step** (the builds that exist up to the one before it): while it is OFF nothing is written bound (the columns are written as they
always were) and the nightly sweep queues nothing; turned ON, the api and the worker write those columns bound to their rows, and the worker's
sweep (05:15 UTC) binds what is stored already. **From PR 4 on** it no longer decides a write: every bound column is always written bound (the
readers refuse format 1 and the database refuses it), and the switch only turns the nightly sweep on (ON: the sweep runs; OFF: it queues nothing).
Steps 1-6 below are the procedure of the builds BEFORE PR 4; the order of the deploy of PR 4 itself is in its own block below.

**PR 4 of the step: the columns refuse format 1. Order of the deploy, exact.** From the build of PR 4 on, `SEALED_BINDING_ENABLED` no longer decides
what is WRITTEN (every bound column is written with its data), it only turns the nightly sweep on; the readers pass `REFUSE_FORMAT_1`; and the
migration `20270328100000_sealed_refuse_format_1` adds a `CHECK` (format byte 2) to 15 columns and narrows `fiscal_reseal_shape_ok`, which the `CHECK` of the seller of a purchase (`excluded_subject_purchases.seller_encrypted`) uses: 16 columns in all, the 16 that the count below prints. The migration
REFUSES TO RUN while one value of those columns is not format 2, so:

0. **Mandatory step before `prisma migrate deploy`: count.** With `DIRECT_DATABASE_URL` pointing at the database to migrate, **with the role that runs
   the migrations** (the owner of the database), run
   `pnpm sealed:count-format1`. Run it from a checkout of the commit that is going to be deployed, with `pnpm install` done and the database reachable from
   there (an image that only holds the production build may not have the script). A `[dotenv-flow] ".env*" files loading failed` line only says that
   there is no `.env` file, and `ELIFECYCLE` after it is `pnpm` reporting the exit code. It reads only (a `READ ONLY` transaction) and prints `table.column=count` for the 16 columns, never a value. Its first line is `database: <host>/<name>` (no credentials): compare it with the host and name of the database you are going to migrate, because the script loads the `.env` files like the other scripts do, and a `.env` can name another `DIRECT_DATABASE_URL` than the one you mean (a variable set in the shell wins), and an empty but migrated database answers all zeros. For the seller of a purchase it also counts a value that is format 2 but shorter than a seal (29 bytes), which `fiscal_reseal_shape_ok` refuses when the `CHECK` is validated and the `DO` block of the migration does not see. Exit 0:
   every count is zero, the migration can run. Exit 1: a count is above zero, DO NOT deploy; let the sweep bind what is left and count again. Exit 2:
   it could not read (no URL, no connection), or the role does not see every row: that is not a zero.
   **Why the role matters:** row level security hides rows from a role without an error, so a role of the application, of the worker, of the replica or any
   other that may `SELECT` but is bound by the policies would count zero over a table that holds format 1. The script checks, for each table it counted,
   that row security does not apply to the role (superuser, `BYPASSRLS`, an owner without `FORCE`, security off) or that a policy shows it every row (the
   `<table>_owner` policy of the role that ran the migrations); otherwise it prints no count and exits 2, naming the tables. Its transaction is `READ COMMITTED` on purpose, whatever the default of
   the session, the role or the database, so that a policy added while it counts is seen by that check. If the ownership of the
   tables was moved to another role after migrating, the policies still name the old one, and that one may have lost its `SELECT`: use a superuser or a role
   with `BYPASSRLS`. Run it on every environment, `platform_dev` of the owner included, and again right
   before the deploy (a pod of the old build can still write format 1 between the count and the deploy).
   **Why the count and not the deploy tells you:** the migration does abort when a value is left (its `DO` block names the table, the column and the
   count), but `prisma migrate deploy` does NOT print that. The script carries its own `BEGIN`, the `RAISE` leaves the transaction aborted and Prisma
   fails to save its log, so on the terminal you see a failed migration without the column. The evidence stays only in the log of Postgres
   (`sealed values not in format 2 (...): webhooks.secret=1 `), if you cannot count first, read it there.
1. With the build BEFORE PR 4 (the one that has the binding and the switch) running everywhere: turn `SEALED_BINDING_ENABLED` on (api AND worker; only when no replica from before the binding is left),
   let the sweep run until the count is zero. Read it with the `pendingBinding` of the sweep log line, or with
   `pnpm sealed:count-format1` (step 0; do not write the `SELECT` by hand: `get_byte(<column>, 0)` fails on an empty value, and the script counts an
   empty value as not format 2, as the `CHECK` does) (the owner's task, on real data: `platform_dev` of the owner too, before the migration runs on it).
   **Run the sweep now** instead of waiting for the night: `pnpm sealed:sweep -- --all --apply` (see "Running the sweeps now" below), then count.
   The nightly sweeps do the same, more slowly: the 05:15 UTC one binds the 9 columns that are not fiscal (`carrier_connections`,
   `channel_connections`, `data_subject_requests`, `plugin_installations`, `webhooks`) of every organization, and the 7 fiscal ones
   (`customer_fiscal_data`, `excluded_subject_purchases`, `fiscal_contingencies`, `fiscal_documents`, `fiscal_issuers`) of an organization with no
   books; those of an organization with books are bound inside its 04:30 UTC check of the books. With a previous key held, the fiscal values of an
   organization with no books are bound by the 04:45 UTC re-seal instead.
2. Count zero in EVERY environment. Only then deploy the build of PR 4 (code and migration in the SAME build), **in a maintenance window** (see
   "Maintenance window" below), in this order: stop the traffic of the api and the worker, count once more (step 0, exit 0), run
   `prisma migrate deploy`, check the constraints (below), recycle the pooler and every open session if `20270328130000_session_utc_dsr_lookups` was among
   the pending migrations (below), start the build of PR 4. No pod of an older build may run again and write format 1: its write
   fails against the CHECK. One `prisma migrate deploy` applies every pending migration in the order of their folder names; do not split it.
3. Never turn the switch on in an environment that still has the build before the binding (it cannot open format 2).
A value left in format 1 in a column of the list is what stops the migration: fix it with the sweep and count again with step 0.
**If `prisma migrate deploy` already ran and failed** (the migration aborted, or a `lock_timeout` of 5 seconds), Prisma has the migration marked as
failed and every next `prisma migrate deploy` stops with `P3009` until you say it is over. Nothing was changed by the aborted run (it is one
transaction, rolled back), so, after the count is zero (or the locks are free):
`pnpm exec prisma migrate resolve --rolled-back 20270328100000_sealed_refuse_format_1`, then `prisma migrate deploy` again. The terminal shows the same
`current transaction is aborted` for both causes; the log of the Postgres server (in a managed database, the logs of the provider) tells them apart:
`sealed values not in format 2` (count again) or `canceling statement due to lock timeout` (free the lock). "It can be run again"
therefore holds for the SQL (it is idempotent over a database it did not change) and not for Prisma, which needs the `resolve` first. `invitations.email_outbox` and `data_subject_requests.notify_to_encrypted` are outside the
list on purpose (owners in the plan). **Before turning `SEALED_BINDING_ENABLED` on (and before the build of PR 4 goes out): no worker of an older build (one from before the build that must be running) may be left.** The sweep job of an
old worker fails `bind-sealed-values` with no retry and the job is removed on failure (`removeOnFail: true`), so the sweep of that night is lost
without a trace, and a later count that is still above zero is the only sign. Check, in the deploy tool, that every process and pod of the worker
(and of the api) runs the new build, and make the step FAIL when one does not: list the workers by image or build tag and stop on any line that is not the
new one (`test "$(<list of the workers that run another build>)" = ""`; the deploy does not continue otherwise). Do not turn the switch on while the
list is not empty. A worker that was killed and replaced takes 60 to 120 seconds to pick up its jobs again: wait that long before counting again.
**After the migration `20270328130000_session_utc_dsr_lookups`** (it sets the session time zone of the roles of the application to UTC): recycle the
pooler (PgBouncer) and every session that was open, so that no connection opened before it keeps another zone, BEFORE mixing builds again. The api and the
worker refuse to start with a zone that is not UTC. The guarantee is the recycle itself: restart the pooler, or `RECONNECT` its server connections
where its admin console has a user in `admin_users` (the `docker-compose.yml` of the repository defines none, only a stats user: there, restart it). `RELOAD`
is not enough (TDD_03). `SHOW timezone` through the pooler with the `DATABASE_URL` of the application (and of the worker) must answer `UTC`, but
it samples ONE server connection of the pool, so a `UTC` does not prove that no old one is left. Whether that migration is pending is read before the deploy
with `pnpm exec prisma migrate status`.
**What the rehearsal measured (50,000 base rows; 200,000 with `fiscal_documents` at 1.23 GB):** the tables are blocked for about 1.6 s with 50,000 rows
and 2.2 s with 200,000; reads are blocked for about 0.85 s, writes for the whole time. A window of 5 to 10 minutes is more than enough. The real risk is
not the size but the `lock_timeout` of 5 seconds: a transaction that has been open for a long time on one of the 10 tables makes the migration give
up. Before the deploy, look at `pg_stat_activity` (`SELECT pid, state, xact_start, left(query, 80) FROM pg_stat_activity WHERE xact_start < now() - interval '3 seconds' ORDER BY xact_start`)
and wait for or end the long ones.
**Maintenance window.** The migration takes SHARE ROW EXCLUSIVE on the 10 tables first and then, for each `ADD CONSTRAINT`, ACCESS EXCLUSIVE, and keeps
them until its COMMIT: it blocks reads too, and it gives up after 5 seconds (`lock_timeout`) if a reader holds a table, with nothing changed (run `migrate resolve` and then it again, see above).
Run it with the traffic of the api and the worker stopped, as a maintenance window (the order is in step 2). Leave room in the window for a
`migrate resolve` and a second attempt.
**Check the constraints after `prisma migrate deploy`.** With the role of the migrations:
```sql
SELECT conrelid::regclass AS table_name, conname, convalidated FROM pg_constraint
 WHERE connamespace = 'public'::regnamespace AND contype = 'c'
   AND (conname LIKE 'chk\_%\_bound' OR conname = 'chk_excluded_subject_purchases_seller')
 ORDER BY 1, 2;
```
Expected: 16 rows (15 `..._bound` and `chk_excluded_subject_purchases_seller`), every one with `convalidated = t`. Fewer rows, or an `f`, means the
protection is not in place.
Rollback: `libs/core/database/rollbacks/20270328100000_sealed_refuse_format_1.rollback.sql` (touches no data,
safe to run twice); roll the code back BEFORE it, because the readers of PR 4 refuse format 1.
**The rollback script does not tell Prisma:** the migration stays recorded as applied, so the next `prisma migrate deploy` says there is nothing to apply and
the `CHECK`s do not come back by themselves (`migrate resolve --rolled-back` does not help: it answers `P3012` for a migration that did not fail). To put
them back when the build of PR 4 returns, count again (step 0) and run the migration by hand with the role of the migrations,
`psql "${DIRECT_DATABASE_URL:?}" -v ON_ERROR_STOP=1 -f libs/core/database/prisma/migrations/20270328100000_sealed_refuse_format_1/migration.sql`, then check
the constraints with the query above.
`psql` does not read the `.env` files: export `DIRECT_DATABASE_URL` in the shell first, and check that it names the host and database that step 0 printed.
Give `psql` the URL without the parameters of Prisma (`?schema=...` makes it fail with `invalid URI query parameter`), and run the command from the root of
the repository (the path of the file is relative).
This is a deploy of the `CHECK`s like the first one: do it in the maintenance window, with the api and the worker stopped, in the order of step 2, with
this `psql` command in the place of `prisma migrate deploy`. It takes the same locks (`ACCESS EXCLUSIVE`, `lock_timeout` of 5 seconds). One successful run is
enough: after the rollback it leaves the 16 constraints validated, and a second run fails at `ADD CONSTRAINT` (they exist) without changing anything. A run
that FAILED (a `lock_timeout`, a value in format 1) changed nothing and can be repeated once its cause is gone.

**What to know first (builds before PR 4).** A replica of a build older than the one that introduced the binding cannot open a bound value: it fails the tag. A
worker would read the secret of a webhook as unreadable and lose the delivery without a retry (a webhook that fails often turns itself off), and
would fail the sends and the health checks of a channel (messages lost, the connection can be marked in error); an old api replica would not open a
session of the login. **There is no way back to an older build once values were bound**; the way out is forward. Before turning the switch on there
is: the build with the switch off writes exactly what the old build wrote.

1. **Roll out the new build in EVERY replica, with the switch OFF.** In any order, api and worker (the api no longer binds new values with the switch off, so no order is required until the switch is turned on): with the switch off nothing is bound, so
   an old and a new replica running together are both safe.
2. **Check that no replica of the old build is left, neither of the api NOR of the worker** (every replica reports the new build). This is the only thing required before turning the switch on. If one is left, stop here.
3. **Turn the switch ON** in the env of the api and of the worker and restart them. The order is indifferent, and a staggered restart (some replicas on, some still off) is safe as long as every replica is the new build: the only thing that breaks is a replica of the old build. From now on new and changed values are written bound, and the
   sweep binds what is stored, every night at 05:15 UTC.
4. **Read the report.** The sweep writes one line per organization and run: `the sealed values were bound to their rows` (all done) or
   `sealed values are still not bound to their rows` (an error line: look at `failed` by code and at `pendingBinding`, the values still without
   the data, by column; `truncated` means the run stopped at its cap and the next night goes on). Repeat the next nights until `pendingBinding`
   is empty and `failed` is `{}` in every organization. The fiscal values of an organization with no books have their own error line, `fiscal values
   are still not bound to their rows` (`failed`, `truncated`): look for it too. With a previous key held that line does not appear: look at the
   `RESEAL_CREDENTIALS` job instead (its failure, and `truncated` in its fiscal line). A job asked again writes its lines again, so there can be
   several per organization and night. For the fiscal values judge the LAST attempt by its `the fiscal values were checked for the previous key and
   the masks` line (every attempt that sweeps writes it; `failed`, `truncated`): an attempt that bound everything writes no `still not bound` line,
   so an older one may be the last of its kind and no longer true.
   A request of the public form of the data requests that reaches a worker replica of the old build after the switch is on is dropped (the job
   does not open); the worker says `a data request job does not open and was dropped` in its log, with nothing of the request. That is one more reason
   to check that no old worker replica is left before turning the switch on: the order is the new worker in every replica first, and only then the
   switch (the job of a request is bound by the api that receives it and opened by a worker).
   While the sweep runs (05:15 UTC), an update of the token of a connection made at that very moment can answer "the connection changed while the
   token was being checked" (the sweep sealed the row again): repeat the update.
5. Leave it ON. Turning it off again only stops the binding of NEW writes and the sweep: it is NOT a way back to an older build, the values
   already bound stay bound.
   **With the switch OFF, in the builds before PR 4**, the writes of the application (a rotated secret of a webhook, a token update, a reconnection, a disconnect or a
   reactivation) write format 1 even over a row that was bound: nothing is lost (it opens just the same, with or without the data) but that row is
   UNBOUND while the switch stays off, and the sweep binds it again when the switch is turned on. So turn it off only knowing that.
6. A value that no key opens is left exactly as it was and is counted; it never blocks the others. Fix its key (see the rotation above) and the
   next night binds it.

**Fiscal values (S18 PR 3).** The tax data of a customer and the credentials of the issuer follow the same switch: deploy every pod of the api and of the worker before turning it on, because from then on editing an issuer or the data of a customer writes format 2 and a pod of the old build cannot open it. Going back to an older build needs those values sealed again in format 1 first. The fiscal sweep runs inside the nightly check of the books of an organization that has them, and for one without books inside the 05:15 UTC sweep (the 04:45 UTC re-seal while a previous key is held); it logs once per organization.

**Fiscal documents (S18 PR 3-B).** The receiver, the built payload and the signed event of a void of every fiscal document follow the same switch, with one purpose each. The api writes the first two on EVERY issue (and the worker the third and the payload of a contingency), so with the switch on every new document is format 2 at once: deploy every pod, api AND worker, with this build BEFORE turning the switch on, and seal these columns again in format 1 BEFORE going back to an older build (a pod of the old build cannot open them). The sweep binds the old documents (a document counts as current only when its receiver AND its payload are bound). During a rotation of the key seal first and calculate masks after: the nightly run does it in that order, but a receiver that only the previous key opens is counted in `maskFailed` until the re-seal has passed over it (it is not a failure of the rotation). A receiver that cannot be opened is an operations matter, not a data loss: a substitute or a remission note made again refuses with `receiver_unreadable`, a credit note is refused with the same reason and is retried by a person once the key or the value is restored; repair it with the re-seal before the deadline of an invalidation that needs a substitute.

The guard of the repository (`pnpm validate:sealed-aad`) is a brake, not a border: it counts the calls that seal without the data, but an alias of the
cipher, a call that passes `undefined` as the data and a direct `encrypt()` are not seen. Until the last step (below) a value of format 1 copied from
another row still opens in any column: the window stays open, and it is the constraint of the database plus the refusal of format 1 by the readers that close it.

The last step of the binding (the columns that refuse a value stored without the data, with a constraint in the database) is PR 4 of the step,
described above ("PR 4 of the step"); it needs a count of zero unbound values in every environment first.

## Running the sweeps now (`pnpm sealed:sweep`)

The command runs the re-seal services of the worker over one organization or all of them, with books or without, and then counts what is left. It
starts no queue, no cron and no processor, and it changes nothing of the Redis of the platform.

- **Where:** with the COMPLETE environment of the DEPLOYED worker, not a selection of it: the command validates the same schema as the worker, so it
  also asks for variables it never uses (`JWT_SECRET`, the storage keys), and `APP_ROLE=worker` (refused without it: it decides how the database is
  opened), `WORKER_RLS_CONTEXT`, `NODE_ENV`, `QUEUE_PREFIX` and the keys must be the ones of the worker. Add two:
  `SEALED_BINDING_ENABLED=true` and `DIRECT_DATABASE_URL` (the owner of the same database, as for the count).
  In the image of the worker: `node sealed-sweep.js` next to `main.js`, as a one-off task. From a checkout: `pnpm sealed:sweep -- <arguments>`
  (it builds the worker first; a build that fails also exits 1, before anything runs). The image of the new build may run it before its migrations: it opens its own sessions in UTC. A pooler that refuses
  the `options` startup parameter stops it from starting: give it the URL of Postgres itself in `DATABASE_URL`.
- **Arguments:** `--all` or `--org <id>` (repeatable). Without `--apply` it only counts and writes nothing. The counts are always of the whole database, also with `--org`. `--apply` binds the values stored without
  their data. `--apply --rotate` also seals again, with the current key, the credentials that open only with the previous one. While a previous key is
  set the fiscal values are sealed again with `--apply` alone, as the nightly job does. **In a rotation always use `--apply --rotate`:** without `--rotate` the credentials are NOT sealed again.
- **The switch:** `--apply` needs `SEALED_BINDING_ENABLED=true` in the environment of the command. It turns nothing on in the api or the worker. It is
  your statement that no replica from before the binding is left: the command never assumes it.
- **Exit 0** (a run without `--apply` only means that the format counts are zero: it sweeps nothing): with `--all --apply`, as many organizations
  were swept as the table holds (numbers, not ids: do not delete organizations while a rotation is swept, or one that was missed can go unnoticed),
  the 16 counts are zero, no value failed and every audit entry was written. **Exit 1:** a count is above zero, a value failed (the line of its organization names the
  code, see "Read the failures"), a receiver could not be opened for its mask (`maskFailed`), an audit entry could not be written, a row changed meanwhile (`conflicts`: run it again) or a run stopped at a cap without progress. Also `N of M organizations were swept: run again`: fewer were swept than the table holds (one was missed, or was created while the command ran). Do not deploy and do
  not retire a key. The count only sees the format, never the key: after a rotation,
  never retire the previous key without an exit 0 of `--all --apply --rotate`, and step 5 still applies.
- **Exit 2, it could not do its work:**
  - `refused: ... SEALED_BINDING_ENABLED`: see above. `--rotate` without a previous key, or an organization that does not exist: fix the arguments.
  - With a previous key set, the command writes only if `CREDENTIALS_ENCRYPTION_KEY` is the key the platform remembers (see "The check of the key
    at start"), because a mistyped key would seal the data under a key nobody else holds. `the platform remembers CREDENTIALS_ENCRYPTION_KEY_PREVIOUS`:
    no api or worker has started with the new key yet (deploy first), or the new key is mistyped. `neither`: this is not the environment of the
    deployed worker. `no memory of the key under this prefix`: check `REDIS_URL` and `QUEUE_PREFIX`. Without
    `QUEUE_PREFIX` the prefix comes from the database name of `DATABASE_URL`: if you changed that URL (the direct one, for a pooler) and the name
    differs, set `QUEUE_PREFIX` to the one of the worker. If Redis really was emptied, start the worker with the right key so that it remembers it
    again, and be sure of the key first: whatever key it starts with is the one remembered (see the limits in the plan). `Redis could not be read`: Redis. Without a
    previous key Redis is not read.
  - `could not count what is left`: no `DIRECT_DATABASE_URL`, it is not the database of `DATABASE_URL` (these are checked before the first write, and
    the run says `Nothing was written`), or its role does not see every row (as in step 0).
  - `<organization id> not swept: <error and code>`: that organization stopped part way. Values of it, and of organizations before it, may already be
    sealed: fix the cause and run again (what is done is skipped).
  - `the organizations could not be listed: <error and code>` (`--all` only): a page of organizations could not be read part way. Values of the
    organizations before it may already be sealed: fix the cause and run again.
  - `the organizations could not be counted: <error and code>` (`--all` only): the passes ran, but how many organizations the table holds could
    not be read, so a missed one cannot be ruled out: fix the cause and run again.
  - `could not run`: the environment is invalid (the variables are named, never their values) or the database cannot be reached.
- **What it leaves out:** the blind index of the sellers. It seals nothing again, its nightly job also erases sellers whose retention ended, and a
  run over a value of format 1 would mark the seller as unreadable. It stays a nightly job.

## The check of the key at start (Step 7.3, owner only)

At start the api and the worker compare a fingerprint of `CREDENTIALS_ENCRYPTION_KEY` (never the key) with the one the platform remembered at the last
start, kept in Redis under `<queue prefix>:platform:credentials-key-check` with no expiry (the queue prefix is the one of the environment, derived from the name
of the database or set by `QUEUE_PREFIX`, so two environments that share a Redis do not see each other's key; a Redis of its own per environment is still the clean way). A key that is a different one would make every connection of every store
open to nothing, with an error to every store; the check says it at start instead.

- **Same key, or the first start:** nothing to do (the first key a platform sees is taken as the right one and remembered).
- **A rotation** (`CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` is set and is the key that was remembered): accepted, the new key is remembered and the old one
  is kept as "the key from before the last rotation" (`<queue prefix>:platform:credentials-key-check:before`). Nothing to do; this is what step 3 of the rotation
  above relies on.
- **A rotation rolled back** (the old key alone comes back, or a replica of the old configuration starts during the rotation): accepted, with a
  warning, because it is the key from before the last rotation; the way back of this runbook (the old key as current and the new one as previous)
  is a rotation too and is accepted the same way.
- **A different key:** the process logs `the key of the credentials is not the one that sealed what the platform holds` (an error, with nothing of the
  key), the gauge `platform_credentials_key_ok` is 0 and `/health/ready` answers 503 with `credentialsKey` down. The process is NOT stopped: with the
  readiness red a rolling deploy keeps the replicas that have the right key and the new ones take no traffic. Put back the right key (or do the rotation
  with the old key as `..._PREVIOUS`) and restart; the readiness goes green.
- **When a rotation is over** (step 6: the old key is retired and nothing is sealed with it any more), delete the key from before the rotation:
  `DEL <queue prefix>:platform:credentials-key-check:before` in the Redis of the platform. While it is there, the old key alone is accepted at start
  as a rotation rolled back; once it is deleted, the old key alone is a wrong key and the readiness says so.
- **When you did mean to change the key and nothing is sealed with the old one** (a new environment, a database that was emptied): delete the memory
  (`DEL <queue prefix>:platform:credentials-key-check` and, if it is there, `DEL <queue prefix>:platform:credentials-key-check:before`, in the Redis of the
  platform) and restart; the new key is remembered.
- **What it does not see:** a Redis that was emptied makes the platform take the key it has as the right one, and the very first start has nothing to
  compare with. It is a brake against a changed key, not a proof that the key opens what is stored. A Redis that cannot be read says nothing of the key
  (a warning in the log; the readiness of Redis is its own); the readiness tries the check again, at most every ten seconds, until it can read it.
  The Redis of the platform must not evict keys that have no expiry (a `noeviction` or `volatile-*` policy): an evicted memory makes the next start take
  its key as the right one.
- **Pin `QUEUE_PREFIX` in every deployed environment.** The memory lives under the prefix of the environment, which, when `QUEUE_PREFIX` is not set, is derived
  from the name of the database: renaming the database changes the prefix, the memory is read as empty and the next start takes its key as the right one
  (a first start), and the keys of the old prefix stay behind. With `QUEUE_PREFIX` set, the memory survives a rename.
