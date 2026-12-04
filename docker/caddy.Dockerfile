# syntax=docker/dockerfile:1
# The reverse proxy of the server with the widget script it serves (Step 7.5-B). Build context: the repository root.
#   docker build -f docker/caddy.Dockerfile .

# Same build base as docker/node-service.Dockerfile
# Pinned by digest; `images-weekly` fails when the tag moves: change both places together
ARG BUILD_IMAGE=node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e
ARG CADDY_IMAGE=caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

FROM ${BUILD_IMAGE} AS build
ENV NX_DAEMON=false CI=true HUSKY=0
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY . .
RUN pnpm exec nx run widget:build

FROM ${CADDY_IMAGE} AS runtime
# Operating system fixes published after the base image was built: never reuse this stage from a cache
RUN apk upgrade --no-cache
# The proxy runs without privileges. The official binary carries a file capability, which the kernel refuses to give a
# container that dropped every capability, and then the binary does not start: the copy leaves it behind
RUN cp /usr/bin/caddy /tmp/caddy && mv /tmp/caddy /usr/bin/caddy \
 && addgroup -g 10001 caddy \
 && adduser -D -H -u 10001 -G caddy caddy \
 && chown -R caddy:caddy /data /config
COPY deploy/caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/dist/apps/widget/widget.js /srv/widget/widget.js
USER caddy
EXPOSE 443
