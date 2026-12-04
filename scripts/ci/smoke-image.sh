#!/usr/bin/env bash
# Starts a built image and checks that it answers, in the mode it has where it is deployed. Used by `security-scan` (ci.yml)
# and by `build-images.yml` (releases and the weekly rebuild), so the two cannot drift apart.
#
#   scripts/ci/smoke-image.sh <api|worker|web|ops|caddy> <image>
#
# It needs, on the host network: Postgres (platform / ci_password / platform_ci), and for api and worker Redis and the object
# storage of .env.example. The api needs the database migrated first.
set -euo pipefail

app=${1:?app}
image=${2:?image}
database=postgresql://platform:ci_password@localhost:5432/platform_ci

wait_for() {
  curl --fail --silent --show-error --retry 20 --retry-delay 1 --retry-connrefused "$@"
}

case "$app" in
  api | worker)
    if [ "$app" = api ]; then port=8080; else port=8081; fi
    docker run -d --name service --network host --env-file .env.example \
      -e NODE_ENV=production -e APP_ROLE="$app" -e PORT="$port" \
      -e DATABASE_URL="$database" \
      -e JWT_SECRET="$(openssl rand -hex 24)" \
      -e CREDENTIALS_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
      -e CONSENT_HASH_KEY="test-only-$(openssl rand -hex 24)" \
      -e UNSUBSCRIBE_TOKEN_KEY="test-only-$(openssl rand -hex 24)" \
      -e SELLER_INDEX_KEY="test-only-$(openssl rand -hex 24)" \
      -e RESEND_API_KEY=re_ci_placeholder \
      -e META_APP_SECRET="$(openssl rand -hex 16)" \
      -e META_WEBHOOK_VERIFY_TOKEN="$(openssl rand -hex 16)" \
      -e BULL_BOARD_ENABLED=true \
      -e FRONTEND_URL=https://app.example.com \
      -e WIDGET_SCRIPT_URL=https://cdn.example.com/widget.js \
      -e TRUST_PROXY_HOPS=1 \
      "$image"
    wait_for "http://localhost:$port/health/ready"
    # Bull Board needs files of node_modules that the image copies by hand: with the flag on, the api does not start
    # without them, and it must answer 401 (not 404) without a token
    if [ "$app" = api ]; then
      status=$(curl --silent --output /dev/null --write-out '%{http_code}' "http://localhost:$port/admin/queues")
      test "$status" = "401" || { echo "Bull Board answered $status, expected 401"; exit 1; }
    fi
    ;;
  web)
    # The web image needs no database: it must serve a page with the CSP its proxy builds
    docker run -d --name service --network host "$image"
    headers=$(mktemp)
    wait_for --dump-header "$headers" --output /dev/null http://localhost:3000/login
    grep --ignore-case --quiet "^content-security-policy:.*script-src[^;]*'nonce-" "$headers"
    # The service worker of web push is built into the image at build time (the runtime image has no esbuild) and must
    # reach the whole origin, with no session and no login redirect
    worker=$(mktemp)
    curl --fail --silent --show-error --dump-header "$headers" --output "$worker" http://localhost:3000/serwist/sw.js
    grep --ignore-case --quiet '^service-worker-allowed: /' "$headers"
    grep --quiet 'notificationclick' "$worker"
    ;;
  ops)
    # On an empty database: every migration, the roles, the owner bootstrap twice (it is idempotent) and a read of row level
    # security. PRISMA_ENGINES_MIRROR points nowhere: the image must carry its engine. Every value here is made up
    run_ops() {
      docker run --rm --network host \
        -e DIRECT_DATABASE_URL="$database" \
        -e DB_APP_PASSWORD=ci_app_password \
        -e DB_WORKER_PASSWORD=ci_worker_password \
        -e SEED_OWNER_EMAIL=owner@example.com \
        -e SEED_ORGANIZATION_NAME='Example organization' \
        -e SEED_STORE_NAME='Example store' \
        -e PRISMA_ENGINES_MIRROR=http://127.0.0.1:1 \
        "$image" "$@"
    }
    run_ops migrate
    run_ops seed
    run_ops seed
    run_ops rls-enforce status
    run_ops constraints status
    # Needs the path aliases of tsconfig.base.json inside the image
    run_ops sealed-count
    run_ops vapid > /dev/null
    # With no bucket named it must start and say so (exit 2)
    code=0
    run_ops bucket-protection status > /dev/null 2>&1 || code=$?
    test "$code" = 2 || { echo "bucket-protection answered $code, expected 2"; exit 1; }
    code=0
    run_ops migrate status > /dev/null 2>&1 || code=$?
    test "$code" = 64 || { echo "migrate with an argument answered $code, expected 64"; exit 1; }
    run_ops help > /dev/null
    if run_ops no-such-command 2> /dev/null; then echo 'an unknown command was accepted'; exit 1; fi
    # On a line of its own: a failure inside `test "$(...)"` would pass as an empty user
    user=$(docker run --rm --entrypoint id "$image" -u)
    [[ "$user" =~ ^[1-9][0-9]*$ ]] || { echo "the image runs as user '$user'"; exit 1; }
    ;;
  caddy)
    # With a certificate made here, the proxy must start without privileges or capabilities, answer its health check and serve
    # the widget script. The whole composition is checked by scripts/ci/production-stack.sh
    tls=$(mktemp -d)
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj '/CN=cdn.example.com' \
      -addext 'subjectAltName=DNS:cdn.example.com' -keyout "$tls/origin.key" -out "$tls/origin.pem" 2> /dev/null
    chmod 755 "$tls"
    chmod 644 "$tls/origin.key" "$tls/origin.pem"
    # The peer of a published port is the gateway of the bridge of Docker
    docker run -d --name service --publish 127.0.0.1:443:443 \
      --cap-drop ALL --security-opt no-new-privileges:true --sysctl net.ipv4.ip_unprivileged_port_start=0 \
      -e API_DOMAIN=api.example.com -e APP_DOMAIN=app.example.com -e CDN_DOMAIN=cdn.example.com \
      -e EDGE_PEER_RANGES=172.16.0.0/12 \
      -v "$tls:/etc/caddy/tls:ro" "$image"
    script=$(mktemp)
    wait_for --retry-all-errors --cacert "$tls/origin.pem" --resolve cdn.example.com:443:127.0.0.1 \
      --output "$script" https://cdn.example.com/widget.js
    test -s "$script"
    docker exec service wget -qO /dev/null http://127.0.0.1:2020/
    user=$(docker exec service id -u)
    [[ "$user" =~ ^[1-9][0-9]*$ ]] || { echo "the image runs as user '$user'"; exit 1; }
    ;;
  *)
    echo "unknown app: $app" >&2
    exit 64
    ;;
esac
