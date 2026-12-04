# The production composition (Step 7.5-B)

One server with Docker (`MVP_TRIM_CHECKLIST.md` §7, D9): reverse proxy, web, api, worker, PostgreSQL, PgBouncer, Redis and
ClamAV. The signing service of the tax authority is defined and off.

> **Not for real data yet.** This composition has **no backups**. Backups, point-in-time recovery, the final database image
> and the restore drill are Step 7.5-D. Until they exist, and until the launch gates of the plan are closed, only made-up
> data goes into it. The database image here is provisional: its base cannot change once real data is written.

Preparing the server, deploying a version and rolling back are Step 7.5-C: this file says what the composition expects.

## What is reachable

Only the proxy publishes a port (443). It answers Cloudflare alone (`EDGE_PEER_RANGES` in `compose.yml`) and serves:

| Host         | What                                                                |
| ------------ | ------------------------------------------------------------------- |
| `APP_DOMAIN` | the web app                                                         |
| `API_DOMAIN` | `/api/v1/*` and `/socket.io/*` of the api. Everything else is a 404 |
| `CDN_DOMAIN` | `/widget.js`                                                        |

`/metrics`, `/health`, `/health/ready`, `/admin/queues` and `/docs` are not public. The proxy writes no access log, and its
log of errors holds no query, no header and no token of an invitation.

The ranges of Cloudflare are written in `compose.yml`: when https://www.cloudflare.com/ips/ changes, they change in a PR.

The server of the web app has no way out: it reaches the api at `API_INTERNAL_URL` (`http://api:8080`) for sign in,
refresh, sign out and accepting an invitation.

## Files of the server

`SECRETS_DIR` is a directory of the server readable by root alone, never a copy inside the repository.

| File                               | From                          | Who gets it           |
| ---------------------------------- | ----------------------------- | --------------------- |
| `app.env`                          | `env/app.env.example`         | api and worker        |
| `api.env`, `worker.env`            | the template of the same name | that service alone    |
| `ops.env`                          | `env/ops.env.example`         | one-off `ops` runs    |
| `postgres.env`                     | `env/postgres.env.example`    | PostgreSQL            |
| `pooler.env`                       | `env/pooler.env.example`      | PostgreSQL, PgBouncer |
| `redis.env`                        | `env/redis.env.example`       | Redis                 |
| `tls/origin.pem`, `tls/origin.key` | the origin certificate of CF  | the proxy             |
| `signer/{NIT}.crt`                 | the certificate of the issuer | the signing service   |

- Files `*.env`: owner `root`, mode `600`, in a directory `root` `700`. Generate each secret on its own with
  `openssl rand -hex 32` (Compose reads `$` in these files, and the passwords go into addresses).
  `CREDENTIALS_ENCRYPTION_KEY` also goes into the password manager: without it the stored credentials are lost.
- `tls/`: `root:10001`, mode `750` (the proxy runs as user and group 10001 and must enter it). `tls/origin.key`:
  `root:10001`, `640`. `tls/origin.pem`: `644`.
- `signer/`: `root:root`, `700`, the certificate `600` (the signing service runs as root without capabilities: it reads what
  root owns). Not tried: the service is never started by a check.
- A file that is missing stops the composition. A secret left empty keeps its service from getting healthy and its log names
  the variable. Optional variables stay commented out.
- A change of a file needs the containers made again (`up -d --force-recreate <service>`), except the passwords of the
  database, below. Whoever can talk to Docker can read the environment of a container: that is root on this server.

### Changing a password of the database

| Password                           | Applied by                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| `DB_APP_PASSWORD`, `DB_WORKER_...` | `ops migrate`, then `DATABASE_URL` of `api.env` / `worker.env` and recreate them |
| `POSTGRES_PASSWORD`                | read only when the volume is made: `ALTER ROLE platform` by hand, then the files |
| `PGBOUNCER_AUTH_PASSWORD`          | read only when the volume is made: `ALTER ROLE pgbouncer` by hand, then recreate |

`env/compose.env.example` holds the host names and the images (the references **by digest** that the release printed).

## Order of a first start (the commands of a deploy are Step 7.5-C)

```sh
dc="docker compose --env-file <compose.env> -f deploy/compose.yml"
$dc up -d --wait postgres pgbouncer redis
$dc --profile ops run --rm ops migrate
$dc --profile ops run --rm ops seed       # once; needs the SEED_* lines of ops.env
$dc up -d --wait
```

The first start of ClamAV takes minutes: it loads its signatures.

## The protection of the bucket

`ops` reaches the database alone. The script of the bucket runs in `ops-bucket`, with the credentials of the operator passed
to the run (`docs/BUCKET_PROTECTION_RUNBOOK.md`):

```sh
$dc run --rm -e AWS_REGION -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e S3_BUCKET ops-bucket bucket-protection status
```

## Memory (estimates, to be measured in the rehearsal)

| Service    | Limit   | Service              | Limit   |
| ---------- | ------- | -------------------- | ------- |
| proxy      | 128 MB  | PgBouncer            | 128 MB  |
| web        | 384 MB  | Redis (384 MB data)  | 640 MB  |
| api        | 896 MB  | ClamAV               | 3584 MB |
| worker     | 1792 MB | signing service      | 768 MB  |
| PostgreSQL | 2048 MB | `ops`, while it runs | 768 MB  |

The lasting ones add up to 10 368 MB of a server of 12 GB; the agent of Step 7.6 needs about 256 MB more.

## The signing service

Defined under the profile `fiscal`, on a network with no way in or out that only the api and the worker share. Nothing starts
it and nothing points at it: electronic invoicing in production is Step 4B.7c-8, and the api refuses `FISCAL_SIGNER_URL` in
production until then.

## The check of CI

The job `production-stack` (`scripts/ci/production-stack.sh`) builds the images, starts this composition with made-up secrets
and its own bucket, and fails if: another service publishes a port, an internal route answers, a missing secret leaves a
service healthy, an address written by the client escapes the rate limit, the log of the proxy holds a query, a peer outside
the edge is answered, or the worker does not process a queued job within 10 seconds.
