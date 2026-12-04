#!/usr/bin/env bash
# Starts the production composition (deploy/compose.yml) with made up secrets and checks it (job `production-stack` of ci.yml,
# Step 7.5-B). It needs the images platform-{api,worker,web,ops,caddy}:ci, Docker, openssl, curl, sudo and port 443 free.
# It builds nothing and removes the project and its volumes when it ends: never run it on a server.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
secrets=$work/secrets
mkdir -p "$secrets/tls" "$secrets/signer"

compose() {
  docker compose --env-file "$work/compose.env" -f "$root/deploy/compose.yml" \
    -f "$root/scripts/ci/production-stack.override.yml" "$@"
}

fail() {
  echo "FAILED: $*" >&2
  exit 1
}

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose ps --all || true
    compose logs --no-color --tail 80 || true
  fi
  compose --profile ops --profile fiscal down --volumes --timeout 10 > /dev/null 2>&1 || true
  sudo rm -rf "$work"
  exit "$status"
}

# set <file> <KEY> <value>: only a variable the template names, so that a template that loses one fails here
put() {
  local file=$1 key=$2 value=$3
  grep -Eq "^(# )?$key=" "$file" || fail "$file does not name $key"
  sed -i -E "s|^(# )?$key=.*|$key=$value|" "$file"
}

hex() { openssl rand -hex "$1"; }

for name in app api worker ops postgres pooler redis; do
  cp "$root/deploy/env/$name.env.example" "$secrets/$name.env"
done
cp "$root/deploy/env/compose.env.example" "$work/compose.env"

put "$work/compose.env" APP_DOMAIN app.platform.test
put "$work/compose.env" API_DOMAIN api.platform.test
put "$work/compose.env" CDN_DOMAIN cdn.platform.test
put "$work/compose.env" SECRETS_DIR "$secrets"
for app in api worker web ops caddy; do
  put "$work/compose.env" "$(echo "$app" | tr '[:lower:]' '[:upper:]')_IMAGE" "platform-$app:ci"
done

postgres_password=$(hex 24)
app_password=$(hex 24)
worker_password=$(hex 24)
redis_password=$(hex 24)
put "$secrets/postgres.env" POSTGRES_PASSWORD "$postgres_password"
put "$secrets/pooler.env" PGBOUNCER_AUTH_PASSWORD "$(hex 24)"
put "$secrets/redis.env" REDIS_PASSWORD "$redis_password"
put "$secrets/ops.env" DIRECT_DATABASE_URL "postgresql://platform:$postgres_password@postgres:5432/platform"
put "$secrets/ops.env" DB_APP_PASSWORD "$app_password"
put "$secrets/ops.env" DB_WORKER_PASSWORD "$worker_password"
put "$secrets/ops.env" SEED_OWNER_EMAIL owner@example.com
put "$secrets/ops.env" SEED_ORGANIZATION_NAME Organization
put "$secrets/ops.env" SEED_STORE_NAME Store
put "$secrets/api.env" DATABASE_URL "postgresql://platform_app:$app_password@pgbouncer:6432/platform"
put "$secrets/worker.env" DATABASE_URL "postgresql://platform_worker:$worker_password@pgbouncer:6432/platform"
put "$secrets/app.env" REDIS_URL "redis://:$redis_password@redis:6379"
for key in JWT_SECRET CREDENTIALS_ENCRYPTION_KEY CONSENT_HASH_KEY UNSUBSCRIBE_TOKEN_KEY SELLER_INDEX_KEY METRICS_BEARER_TOKEN; do
  put "$secrets/app.env" "$key" "$(hex 32)"
done
put "$secrets/app.env" AWS_ACCESS_KEY_ID ci_access_key
put "$secrets/app.env" AWS_SECRET_ACCESS_KEY ci_secret_key
put "$secrets/app.env" S3_BUCKET platform-ci
put "$secrets/app.env" RESEND_API_KEY re_made_up
put "$secrets/app.env" EMAIL_FROM noreply@platform.test
put "$secrets/app.env" META_APP_SECRET "$(hex 16)"
put "$secrets/app.env" META_WEBHOOK_VERIFY_TOKEN "$(hex 16)"

# The certificate of the origin, with the permissions deploy/README.md asks for: the key readable by the group of the proxy
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj '/CN=platform.test' \
  -addext 'subjectAltName=DNS:app.platform.test,DNS:api.platform.test,DNS:cdn.platform.test' \
  -keyout "$secrets/tls/origin.key" -out "$secrets/tls/origin.pem" 2> /dev/null
# curl checks the proxy against its own copy: the directory is closed to the user of the runner
cp "$secrets/tls/origin.pem" "$work/origin.pem"
chmod 644 "$secrets/tls/origin.pem"
chmod 640 "$secrets/tls/origin.key"
chmod 750 "$secrets/tls"
sudo chown root:10001 "$secrets/tls" "$secrets/tls/origin.key"

trap cleanup EXIT
compose config --quiet

echo '== a missing file of secrets stops the composition'
mv "$secrets/redis.env" "$work/redis.env.away"
if compose config --quiet 2> /dev/null; then fail 'the composition was accepted without redis.env'; fi
mv "$work/redis.env.away" "$secrets/redis.env"

# refused <service> <file> <KEY>: with that secret empty the service never gets healthy, and its log names the variable
refused() {
  local service=$1 file=$secrets/$2.env key=$3
  cp "$file" "$work/kept.env"
  put "$file" "$key" ''
  if compose up --detach --no-deps --wait --wait-timeout 40 "$service" > /dev/null 2>&1; then
    fail "$service got healthy without $key"
  fi
  # Read from a file: `grep -q` would close a pipe early and, with pipefail, the writer would fail a match
  compose logs --no-color "$service" > "$work/refused.log"
  grep -q "$key" "$work/refused.log" || fail "$service did not stop for $key"
  compose rm --stop --force "$service" > /dev/null
  cp "$work/kept.env" "$file"
}

echo '== a missing secret keeps a service of the data down'
refused redis redis REDIS_PASSWORD
refused postgres pooler PGBOUNCER_AUTH_PASSWORD

echo '== migrations and the first owner'
compose up --detach --wait --wait-timeout 180 postgres pgbouncer redis seaweedfs
compose --profile ops run --rm ops migrate
compose --profile ops run --rm ops seed

echo '== a missing secret keeps the api and the worker down'
refused api app JWT_SECRET
refused api api DATABASE_URL
refused worker app CREDENTIALS_ENCRYPTION_KEY
refused worker app METRICS_BEARER_TOKEN

echo '== the whole composition gets healthy'
compose up --detach --wait --wait-timeout 600

echo '== the signing service is off and only the proxy publishes a port'
# On a line of its own: a failing `ps` stops the script instead of reading as "not started"
services=$(compose ps --all --services)
grep -qx api <<< "$services" || fail 'the list of services is not the one of the composition'
if grep -qx firmador <<< "$services"; then fail 'the signing service was started'; fi
published=$(docker ps --filter label=com.docker.compose.project=platform-production \
  --format '{{.Label "com.docker.compose.service"}} {{.Ports}}' | grep -- '->' | cut -d ' ' -f 1 | sort -u)
[ "$published" = caddy ] || fail "ports are published by: $published"

# status <host> <path> [curl arguments]: the status of the proxy, the size of the body after it
status() {
  local host=$1 path=$2
  shift 2
  curl --silent --show-error --max-time 20 --path-as-is --cacert "$work/origin.pem" \
    --resolve "$host:443:127.0.0.1" --output "$work/body" --write-out '%{http_code} %{size_download}' \
    "$@" "https://$host$path"
}

# cut_off <why> <host> <path> [curl arguments]: the proxy closed a connection it had accepted. Any other failure of curl
# (nothing listening, a timeout, a certificate) proves nothing and fails the check
cut_off() {
  local why=$1 code=0
  shift
  status "$@" > /dev/null 2>&1 || code=$?
  case "$code" in
    52 | 56 | 92) ;;
    *) fail "$why: curl ended with $code, expected a connection closed by the proxy" ;;
  esac
}

echo '== the internal routes are not public'
for path in /metrics /METRICS //metrics /health /health/ready /admin/queues /docs / /api \
  /api/../metrics /api/v1/../../metrics /api/v1/%2e%2e/%2e%2e/metrics; do
  answer=$(status api.platform.test "$path")
  # An empty 404 is the one of the proxy: the service answers its own with a body
  [ "$answer" = '404 0' ] || fail "$path answered $answer"
done
compose exec -T api wget -qO /dev/null http://127.0.0.1:8080/health/ready

echo '== what is public answers'
answer=$(status api.platform.test /api/v1/unknown-route)
[[ "$answer" =~ ^404\ [1-9] ]] || fail "an unknown route of the api answered $answer"
answer=$(status app.platform.test /login)
[[ "$answer" = 200\ * ]] || fail "the web app answered $answer"
answer=$(status cdn.platform.test /widget.js)
[[ "$answer" =~ ^200\ [1-9] ]] || fail "the widget script answered $answer"
answer=$(status cdn.platform.test /other)
[ "$answer" = '404 0' ] || fail "another file of the widget host answered $answer"
cut_off 'a name that is not ours' other.platform.test / --insecure

# ask <email> <X-Forwarded-For> [curl arguments]: a magic link request, as the edge would forward it
ask() {
  local email=$1 forwarded=$2
  shift 2
  status api.platform.test /api/v1/auth/magic-link/request --header 'content-type: application/json' \
    --header "x-forwarded-for: $forwarded" --data "{\"email\":\"$email\"}" "$@" | cut -d ' ' -f 1
}

tokens() {
  compose exec -T postgres psql -U platform -d platform -tAc 'select count(*) from verification_tokens'
}

echo '== a queued job is processed by the worker within 10 seconds'
[ "$(tokens)" = 0 ] || fail 'there is a token before anybody asked'
started=$(date +%s)
answer=$(ask owner@example.com 198.51.100.1)
[[ "$answer" =~ ^20 ]] || fail "the magic link request answered $answer"
# The exact count: a read that fails gives nothing, which must not read as done
until [ "$(tokens)" = 1 ]; do
  [ $(($(date +%s) - started)) -lt 10 ] || fail 'the worker did not process the job in 10 seconds'
  sleep 0.5
done

echo '== an address written by the client is not believed'
# The edge appends the address it saw to whatever the client sent: only that one counts. 5 requests a minute per address
for attempt in 1 2 3 4 5; do
  answer=$(ask "a$attempt@example.com" "203.0.113.$attempt, 198.51.100.7")
  [[ "$answer" =~ ^20 ]] || fail "request $attempt answered $answer"
done
answer=$(ask a6@example.com '203.0.113.6, 198.51.100.7' --header 'cf-connecting-ip: 203.0.113.99' --header 'x-real-ip: 203.0.113.99')
[ "$answer" = 429 ] || fail "a forged address escaped the limit: $answer"
answer=$(ask b1@example.com 198.51.100.8)
[[ "$answer" =~ ^20 ]] || fail "another address was limited with the first: $answer"

# The web app signs people in from its own server, which reaches the api on a network of the server and hands on the
# X-Forwarded-For it got: the api must be reached (its 401, not the 500 of an api out of reach) and count the same address
# sign_in <X-Forwarded-For>: a consumption of a link nobody sent, through the web app
sign_in() {
  status app.platform.test /auth/consume --header 'origin: https://app.platform.test' \
    --header 'content-type: application/json' --header "x-forwarded-for: $1" \
    --data '{"token":"a-link-nobody-sent"}' | cut -d ' ' -f 1
}

echo '== the web app reaches the api, and the api counts the client behind it'
for attempt in 1 2 3 4 5; do
  answer=$(sign_in "203.0.113.$attempt, 198.51.100.20")
  [ "$answer" = 401 ] || fail "sign in $attempt through the web app answered $answer"
done
grep -q AUTH_TOKEN_INVALID "$work/body" || fail 'the answer through the web app is not the one of the api'
answer=$(sign_in '203.0.113.6, 198.51.100.20')
[ "$answer" = 429 ] || fail "a forged address escaped the limit through the web app: $answer"
answer=$(sign_in 198.51.100.21)
[ "$answer" = 401 ] || fail "another address was limited with the first through the web app: $answer"

echo '== the log of the proxy holds no query, no header and no token of an invitation'
compose stop web > /dev/null
answer=$(status app.platform.test '/login?token=query-that-must-not-be-logged' --header 'referer: header-that-must-not-be-logged')
[[ "$answer" = 502\ * ]] || fail "with the web app stopped the proxy answered $answer"
answer=$(status app.platform.test '//Invitations//path-that-must-not-be-logged')
[[ "$answer" = 502\ * ]] || fail "an invitation with the web app stopped answered $answer"
compose logs --no-color caddy > "$work/caddy.log"
grep -qi 'invitations//REDACTED' "$work/caddy.log" || fail 'the proxy logged no failed invitation to read'
if grep -q 'must-not-be-logged' "$work/caddy.log"; then fail 'the log of the proxy holds a secret'; fi

echo '== a peer that is not the edge is cut off'
printf 'services:\n  caddy:\n    environment:\n      EDGE_PEER_RANGES: 203.0.113.0/24\n' > "$work/elsewhere.yml"
compose -f "$work/elsewhere.yml" up --detach --no-deps --wait --wait-timeout 60 caddy
cut_off 'a peer outside the ranges of the edge' api.platform.test /api/v1/unknown-route

echo 'the production composition passed'
