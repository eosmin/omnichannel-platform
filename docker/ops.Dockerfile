# syntax=docker/dockerfile:1

# The operations image: migrations, role passwords, the owner bootstrap (seed) and the scripts of the owner, run by hand on the
# server as one-off containers. It holds no credential: every one comes from the environment of the run. Build context: the
# repository root.
#
#   docker build -f docker/ops.Dockerfile -t platform-ops .
#   docker run --rm --env DIRECT_DATABASE_URL --env DB_APP_PASSWORD --env DB_WORKER_PASSWORD platform-ops migrate
#
# Same base as the runtime of docker/node-service.Dockerfile, pinned by digest (`images-weekly` fails when the tag moves)
ARG BASE_IMAGE=node:24.20.0-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf

FROM ${BASE_IMAGE} AS deps
ENV CI=true HUSKY=0
WORKDIR /ops
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# The production dependencies of the lockfile, the ones `pnpm audit --prod` watches: no tool of the build or of the tests.
# No lifecycle script runs: the `prepare` of the root calls husky, a development tool that is not installed here
RUN pnpm install --frozen-lockfile --prod --ignore-scripts
COPY prisma.config.ts tsconfig.base.json ./
COPY libs ./libs
COPY scripts ./scripts
COPY docker/ops-command.sh ./docker/ops-command.sh
# `generate` writes the client the seed uses and `-v` downloads the schema engine, so a run on the server needs no download.
# The address is a placeholder: neither command connects
RUN DIRECT_DATABASE_URL=postgresql://build@127.0.0.1:1/build node_modules/.bin/prisma generate \
 && DIRECT_DATABASE_URL=postgresql://build@127.0.0.1:1/build node_modules/.bin/prisma -v

FROM ${BASE_IMAGE} AS runtime
ENV NODE_ENV=production TZ=UTC PATH=/ops/node_modules/.bin:$PATH
# Operating system fixes published after the base image was built: never reuse this stage from a cache
RUN apk upgrade --no-cache
RUN rm -rf /usr/local/lib/node_modules /opt/yarn* \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /ops
# Owned by root: the user of the container cannot change the code it runs with the credentials of the owner
COPY --from=deps /ops/ ./
USER node
ENTRYPOINT ["sh", "/ops/docker/ops-command.sh"]
CMD ["help"]
