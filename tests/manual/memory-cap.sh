#!/usr/bin/env bash
# What a memory cap around gatekeeper_analytics does to a runaway query. Run by hand as root on
# Linux with the cgroup v1 memory controller; not part of scripts/check.sh, since CI may not be
# allowed to create cgroups. Uses two throwaway PostgreSQL 16 clusters: analytics inside a capped
# child of this shell's cgroup, gatekeeper_app outside it.
#
# Exit 0: every expectation held. 1: one did not. 2: NOT TESTED, the limit cannot be enforced.
set +x
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

BIN="${GATEKEEPER_PG_BIN:-/usr/lib/postgresql/16/bin}"
LIMIT_BYTES=$((512 * 1024 * 1024))
# Address space per process for scenario B, in KiB. The shared memory counts towards it.
# Two runaway backends at once must fit: 2 x (320 MB - about 111 MB at idle) + shared memory.
VLIMIT_KB=$((320 * 1024))
export ANALYTICS_PORT=55441 APP_PORT=55442
SHARED_PORT=55443

not_tested() {
  printf 'NOT TESTED: %s\n' "$1" >&2
  exit 2
}

[[ "$(id -u)" == 0 ]] || not_tested 'root is needed to create a cgroup'
[[ -x "$BIN/postgres" ]] || not_tested "no PostgreSQL in $BIN"
for tool in setpriv python3 openssl psql; do
  command -v "$tool" >/dev/null || not_tested "$tool is missing"
done
own="$(awk -F: '$2 == "memory" { print $3 }' /proc/self/cgroup)"
[[ -n "$own" && -d "/sys/fs/cgroup/memory$own" ]] || not_tested 'no cgroup v1 memory controller'
CG="/sys/fs/cgroup/memory${own%/}/gk-memcap-$$"
WORK=''
declare -A PID=()

stop_cluster() {
  local name="$1"
  [[ -n "${PID[$name]:-}" ]] || return 0
  # SIGQUIT is PostgreSQL's immediate shutdown. The process is the postmaster started below.
  kill -QUIT "${PID[$name]}" 2>/dev/null || true
  wait "${PID[$name]}" 2>/dev/null || true
  unset "PID[$name]"
}

cleanup() {
  local name
  for name in "${!PID[@]}"; do stop_cluster "$name"; done
  [[ -z "$WORK" ]] || rm -rf "$WORK"
  if [[ -d "$CG" ]]; then
    for _ in $(seq 50); do
      rmdir "$CG" 2>/dev/null && break
      sleep 0.1
    done
    [[ ! -d "$CG" ]] || printf 'could not remove %s\n' "$CG" >&2
  fi
}
trap cleanup EXIT
trap 'exit 1' INT TERM

mkdir "$CG" || not_tested 'cannot create a child cgroup'
echo "$LIMIT_BYTES" >"$CG/memory.limit_in_bytes" || not_tested 'cannot set the memory limit'
[[ "$(cat "$CG/memory.limit_in_bytes")" == "$LIMIT_BYTES" ]] || not_tested 'the limit was not stored'
# No swap for these processes: a limit on memory plus swap where the kernel has one.
if [[ -e "$CG/memory.memsw.limit_in_bytes" ]]; then
  echo "$LIMIT_BYTES" >"$CG/memory.memsw.limit_in_bytes" || not_tested 'cannot limit swap'
elif [[ "$(wc -l </proc/swaps)" -gt 1 ]]; then
  not_tested 'there is swap and no memsw controller to limit it'
fi

# The limit is shown to be real with a throwaway process that writes twice as much.
status=0
bash -c 'echo $$ >"$1/cgroup.procs" && exec python3 -I -c "import sys; x = b\"x\" * int(sys.argv[1])" "$2"' \
  _ "$CG" $((LIMIT_BYTES * 2)) || status=$?
kills="$(awk '$1 == "oom_kill" { print $2 }' "$CG/memory.oom_control")"
[[ "$status" == 137 && "${kills:-0}" -ge 1 ]] ||
  not_tested "the limit is not enforced (probe exit $status, oom_kill ${kills:-unknown})"
printf 'limit %s bytes is enforced: probe exit %s, oom_kill %s, failcnt %s\n' \
  "$LIMIT_BYTES" "$status" "$kills" "$(cat "$CG/memory.failcnt")"

WORK="$(mktemp -d /tmp/gk-memcap.XXXXXX)"
chown postgres:postgres "$WORK"
export PGHOST=127.0.0.1 PGUSER=gk_admin
PGPASSWORD="$(openssl rand -hex 24)"
RO_PASSWORD="$(openssl rand -hex 24)"
APP_PASSWORD="$(openssl rand -hex 24)"
export PGPASSWORD RO_PASSWORD APP_PASSWORD CG

as_postgres() {
  setpriv --reuid=postgres --regid=postgres --init-groups "$@"
}

# <name>
init_cluster() {
  (umask 077 && printf '%s' "$PGPASSWORD" >"$WORK/pwfile")
  chown postgres:postgres "$WORK/pwfile"
  (cd / && as_postgres "$BIN/initdb" -D "$WORK/$1" -U "$PGUSER" --pwfile="$WORK/pwfile" \
    --auth=scram-sha-256 --encoding=UTF8 --locale=C >/dev/null)
  rm "$WORK/pwfile"
}

# <name> <port> <cgroup or ''> <ulimit -v in KiB or ''>
start_cluster() {
  local name="$1" port="$2" group="$3" vlimit="$4"
  (
    cd /
    [[ -z "$group" ]] || echo "$BASHPID" >"$group/cgroup.procs"
    [[ -z "$vlimit" ]] || ulimit -v "$vlimit"
    exec setpriv --reuid=postgres --regid=postgres --init-groups "$BIN/postgres" -D "$WORK/$name" \
      -p "$port" -c listen_addresses=127.0.0.1 -c unix_socket_directories= \
      -c max_connections=10 -c shared_buffers=32MB
  ) >>"$WORK/$name.log" 2>&1 &
  PID[$name]=$!
  for _ in $(seq 100); do
    "$BIN/pg_isready" -q -h 127.0.0.1 -p "$port" && return 0
    sleep 0.1
  done
  tail -20 "$WORK/$name.log" >&2
  not_tested "cluster $name did not start"
}

# migrate.sh works on one server holding both databases, so every cluster gets both and only
# the relevant one of each is used.
prepare() {
  local port="$1" command
  for command in bootstrap up seed; do PGPORT="$port" bash scripts/migrate.sh "$command" >/dev/null; done
  PGPORT="$port" psql -X -q -v ON_ERROR_STOP=1 -d postgres \
    -v ro="$RO_PASSWORD" -v app="$APP_PASSWORD" <<'SQL'
ALTER ROLE gatekeeper_ro PASSWORD :'ro';
ALTER ROLE gatekeeper_app_rw PASSWORD :'app';
\connect gatekeeper_app
INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'memory-cap');
SQL
}

failures=0
drive() {
  local status=0
  ./node_modules/.bin/tsx tests/manual/memory-cap.ts "$@" || status=$?
  ((status == 0)) || failures=1
}

# What the server logged about the crash, without statements.
server_notes() {
  grep -aE 'terminated by signal|reinitializing|ready to accept|out of memory|not properly shut down|redo ' \
    "$WORK/$1.log" | sed 's/^/  server: /' | tail -8 || true
  : >"$WORK/$1.log"
}

for name in analytics app shared; do init_cluster "$name"; done
start_cluster analytics "$ANALYTICS_PORT" '' ''
prepare "$ANALYTICS_PORT"
drive load "$ANALYTICS_PORT"
stop_cluster analytics
start_cluster app "$APP_PORT" '' ''
prepare "$APP_PORT"

echo '== A: cgroup cap only'
for shape in join sort; do
  : >"$WORK/analytics.log"
  start_cluster analytics "$ANALYTICS_PORT" "$CG" ''
  drive runaway "$shape"
  server_notes analytics
  stop_cluster analytics
done

echo "== B: cgroup cap and ulimit -v $VLIMIT_KB KiB per process"
: >"$WORK/analytics.log"
start_cluster analytics "$ANALYTICS_PORT" "$CG" "$VLIMIT_KB"
drive limited join
drive limited sort
server_notes analytics
stop_cluster analytics

echo '== C: the heaviest statements the guard accepts, two at once (cgroup cap only)'
for data in ordinary large; do
  : >"$WORK/analytics.log"
  start_cluster analytics "$ANALYTICS_PORT" "$CG" ''
  drive accepted "$data"
  server_notes analytics
  stop_cluster analytics
done
echo '== C with ulimit -v'
: >"$WORK/analytics.log"
start_cluster analytics "$ANALYTICS_PORT" "$CG" "$VLIMIT_KB"
drive accepted large ulimit
server_notes analytics
stop_cluster analytics

echo '== D (contrast): one capped cluster holding both databases'
stop_cluster app
start_cluster shared "$SHARED_PORT" '' ''
prepare "$SHARED_PORT"
drive load "$SHARED_PORT"
stop_cluster shared
: >"$WORK/shared.log"
start_cluster shared "$SHARED_PORT" "$CG" ''
ANALYTICS_PORT="$SHARED_PORT" APP_PORT="$SHARED_PORT" drive shared
server_notes shared
stop_cluster shared

if ((failures)); then
  echo 'RESULT: at least one expectation did not hold'
  exit 1
fi
echo 'RESULT: every expectation held'
