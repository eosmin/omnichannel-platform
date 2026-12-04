#!/bin/sh
# The commands of the operations image (docker/ops.Dockerfile). A closed list on purpose: nothing here runs by itself, and the
# one script that changes how the worker is limited by row level security is not offered (it is run by hand, TDD_03 §5.4a).
set -eu
cd /ops

usage() {
  echo 'usage: ops <command> [arguments]'
  echo '  migrate            apply the migrations and give the database roles their passwords'
  echo '  seed               create the owner, the organization and the first store (idempotent)'
  echo '  rls-enforce        status | on | off: row level security'
  echo '  constraints        status | run: the constraints created NOT VALID'
  echo '  sealed-count       count the sealed values of the old format'
  echo '  bucket-protection  status | apply | revert: the protection of the bucket'
  echo '  vapid              print a new pair of web push keys'
}

command=${1:-help}
if [ "$#" -gt 0 ]; then shift; fi

case "$command" in
  migrate)
    # `migrate status` must not migrate: this command takes nothing
    if [ "$#" -gt 0 ]; then
      usage >&2
      exit 64
    fi
    prisma migrate deploy
    exec tsx scripts/set-db-role-passwords.ts
    ;;
  seed) exec prisma db seed "$@" ;;
  rls-enforce) exec tsx scripts/rls-enforce.ts "$@" ;;
  constraints) exec tsx scripts/validate-not-valid-constraints.ts "$@" ;;
  sealed-count) exec tsx --tsconfig tsconfig.base.json scripts/count-sealed-format1.ts "$@" ;;
  bucket-protection) exec tsx scripts/bucket-protection.ts "$@" ;;
  vapid) exec tsx scripts/generate-vapid-keys.ts "$@" ;;
  help) usage ;;
  *)
    usage >&2
    exit 64
    ;;
esac
