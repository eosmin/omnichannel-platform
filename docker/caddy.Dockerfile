# syntax=docker/dockerfile:1
# The reverse proxy of the server with the widget script it serves (Step 7.5-B). Build context: the repository root.
#   docker build -f docker/caddy.Dockerfile .

# Same build base as docker/node-service.Dockerfile
# Pinned by digest; `images-weekly` fails when the tag moves: change both places together
ARG BUILD_IMAGE=node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e
ARG GO_IMAGE=golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab
ARG RUNTIME_IMAGE=alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

FROM ${BUILD_IMAGE} AS build
ENV NX_DAEMON=false CI=true HUSKY=0
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY . .
RUN pnpm exec nx run widget:build

# Caddy is compiled from source: its official 2.11.9 binary carries golang.org/x/net 0.60.0 (CVE-2026-78661, fixed in 0.62.0)
# and no release of Caddy takes the fix yet. The versions are those of docker/caddy/go.mod, each module checked against go.sum;
# `security-scan (caddy)` reads them in the binary. The tags are the ones of the official releases (no database drivers)
FROM ${GO_IMAGE} AS proxy
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
WORKDIR /src
COPY docker/caddy/go.mod docker/caddy/go.sum ./
RUN go mod download
COPY docker/caddy/main.go ./
RUN go build -mod=readonly -trimpath -tags=nobadger,nomysql,nopgx -ldflags='-s -w' -o /out/caddy .

FROM ${RUNTIME_IMAGE} AS runtime
# Operating system fixes published after the base image was built: never reuse this stage from a cache
RUN apk upgrade --no-cache
# The proxy runs without privileges, and its binary carries no file capability (a container that dropped every capability
# could not start one that did)
RUN addgroup -g 10001 caddy \
 && adduser -D -H -u 10001 -G caddy caddy \
 && mkdir -p /data /config \
 && chown -R caddy:caddy /data /config
ENV XDG_CONFIG_HOME=/config XDG_DATA_HOME=/data
COPY --from=proxy /out/caddy /usr/bin/caddy
COPY deploy/caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/dist/apps/widget/widget.js /srv/widget/widget.js
USER caddy
EXPOSE 443
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
