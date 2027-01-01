#!/usr/bin/env bash
# Database administration for the two Gatekeeper databases.
#
#   bootstrap            create gatekeeper_analytics and gatekeeper_app (db/bootstrap.sql)
#   up                   apply pending migrations, then db/roles.sql
#   down --destroy-data  roll back every applied migration (all data is lost)
#   roles-down           undo db/roles.sql
#   seed                 load db/seed.sql (synthetic test data) into gatekeeper_analytics
#
# The connection comes from the libpq variables PGHOST, PGPORT, PGUSER, and PGPASSWORD (or a
# password file) of a database administrator that no runtime uses. No connection string is
# taken as an argument, and nothing here prints one or a password.
set +x
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

die() {
  printf 'migrate: %s\n' "$1" >&2
  exit 1
}

usage() {
  die 'usage: migrate.sh bootstrap | up | down --destroy-data | roles-down | seed'
}

[[ -n "${PGHOST:-}" && -n "${PGUSER:-}" ]] || die 'PGHOST and PGUSER must be set'
export PGOPTIONS='-c client_min_messages=warning'

run_psql() {
  local database="$1"
  shift
  psql -X -q --no-password -v ON_ERROR_STOP=1 -d "$database" "$@"
}

# <database> <version>
migrations=(
  'gatekeeper_analytics 0001_analytics_init'
  'gatekeeper_app 0002_app_init'
  'gatekeeper_app 0003_task_identity_immutable'
)

# Applies or rolls back one migration and records it, in a single transaction. The
# advisory lock serializes concurrent runners; a database without the version table after
# a rollback is left as it was found.
migrate_one() {
  local direction="$1" database="$2" version="$3"
  local file="db/migrations/$version.sql" wanted='NOT'
  if [[ "$direction" == down ]]; then
    file="db/migrations/$version.rollback.sql"
    wanted=''
  fi
  [[ -r "$file" ]] || die "missing $file"
  run_psql "$database" --single-transaction -f - <<SQL
SELECT pg_advisory_xact_lock(hashtext('gatekeeper_migrate')) \g /dev/null
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version    text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SELECT $wanted EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '$version') AS pending \gset
\if :pending
  \i $file
  $([[ "$direction" == up ]] &&
    printf "INSERT INTO public.schema_migrations (version) VALUES ('%s');" "$version" ||
    printf "DELETE FROM public.schema_migrations WHERE version = '%s';" "$version")
  \echo $direction $version
\endif
SELECT NOT EXISTS (SELECT 1 FROM public.schema_migrations) AS empty \gset
\if :empty
  DROP TABLE public.schema_migrations;
\endif
SQL
}

command="${1:-}"
case "$command" in
  bootstrap)
    [[ $# -eq 1 ]] || usage
    run_psql "${PGDATABASE:-postgres}" -f db/bootstrap.sql
    ;;
  up)
    [[ $# -eq 1 ]] || usage
    for entry in "${migrations[@]}"; do
      read -r database version <<<"$entry"
      migrate_one up "$database" "$version"
    done
    run_psql gatekeeper_app -f db/roles.sql
    ;;
  down)
    [[ $# -eq 2 && "$2" == --destroy-data ]] || die 'down destroys all data: pass --destroy-data'
    for ((i = ${#migrations[@]} - 1; i >= 0; i--)); do
      read -r database version <<<"${migrations[i]}"
      migrate_one down "$database" "$version"
    done
    ;;
  roles-down)
    [[ $# -eq 1 ]] || usage
    run_psql gatekeeper_app -f db/roles.undo.sql
    ;;
  seed)
    [[ $# -eq 1 ]] || usage
    run_psql gatekeeper_analytics --single-transaction -f db/seed.sql
    ;;
  *)
    usage
    ;;
esac
