# Memory limit for gatekeeper_analytics (example)

PostgreSQL has no per-backend memory limit. The SQL guard refuses the shapes known to use much
memory; anything the planner does beyond them is contained by the limits below. They are a
condition of running the gateway, not an extra.

**Status: [`compose.example.yaml`](compose.example.yaml) is NOT TESTED.** No Docker daemon is
available where it was written, so the official `postgres:16` image and its entrypoint have never
run with it. The memory mechanisms were run without containers, with a cgroup and `ulimit -v`, by
`tests/manual/memory-cap.sh` (results in [`docs/status.md`](../docs/status.md)).
`tests/unit/deployEntrypoint.test.ts` runs the compose entrypoint script in plain bash with
stand-ins for `gosu`, `install` and `docker-entrypoint.sh`. It shows that the limit applies after
the change of user and reaches child processes, and that the arguments and the password are passed
on. It does not show that the real `gosu` or PostgreSQL start under it, that the real entrypoint
works when started as `postgres`, that `initdb` succeeds on an empty volume, or that the data
directory and the secret file have the ownership and permissions assumed.

## Required: byte-order collation

`gatekeeper_analytics` must use the libc provider with collation `C` or `POSIX`, and so must every
column of its four tables (explicitly, or by using the database default). Under a linguistic
collation such as `en_US.UTF-8`, comparing long runs of one character took about 25 s although
`statement_timeout` is 3 s; with `C` it took 11 ms. An ICU database is refused even when it reports
`datcollate` `C`, and so is `C.UTF-8`. `db/roles.sql` fails on anything else, so
`scripts/migrate.sh up` fails, and the gateway checks again before the statements of every
transaction. A refused transaction is logged with the code `ANALYTICS_COLLATION_UNSAFE`.

`db/bootstrap.sql` creates the database with the cluster's default. On a cluster whose default is
not `C`, either initialize the cluster with `--lc-collate=C`, or create the database before
`migrate.sh`:

    CREATE DATABASE gatekeeper_analytics TEMPLATE template0 LOCALE_PROVIDER libc LC_COLLATE 'C';

An existing database cannot change its collation: create a new one and load the data again. The
compose file sets `--lc-collate=C` through `POSTGRES_INITDB_ARGS`, which applies to an empty volume
only.

**Sorting is by bytes:** every uppercase ASCII letter sorts before every lowercase one (`Zebra`
before `apple`), and accented letters sort after `z`. `gatekeeper_app` is not affected.

## What is required

| Limit | Why |
| --- | --- |
| A server of its own for `gatekeeper_analytics`, in its own container or process tree | See below |
| A hard memory limit on it, swap disabled | A runaway query cannot take the host's memory |
| `ulimit -v` per process, below that limit, set after the change to the `postgres` user | A runaway backend fails with SQLSTATE `53200` and the other sessions continue. `gosu` does not start under it |
| Low `max_connections` | The sizing below counts sessions. The gateway's pool holds at most 2 |

**`gatekeeper_app` must not share the server.** When the kernel kills one backend for memory, the
postmaster ends every session of that server and recovers. Uncommitted work of all of them is
lost and clients see reset connections.

## Sizing

`ulimit -v` counts address space, shared memory included. The per-process limit prevents a kernel
kill only if all sessions that can run away at once fit:

    sessions x (ulimit -v - address space of an idle backend) + shared memory + other processes < container limit

An idle backend had 111 MB of address space with `shared_buffers` of 32 MB (PostgreSQL 16.16).
The example assumes about 207 MB with 128 MB, which was not measured: measure it
(`VmSize` in `/proc/<pid>/status`).

Count 3 sessions for each gateway process, not 2. The pool holds 2, but a session it drops after
an oversized result can still exist on the server beside 2 new ones: a review saw 3 sessions, 2 of
them active. With the example's `ulimit -v` of 448 MB, three sessions give
3 x (448 - 207) + 128 + about 100 = 951 MB, under 1 GB. More gateway processes mean more sessions:
lower `ulimit -v` or raise the container limit. Loading data and maintenance run under the same
limit.

## scripts/migrate.sh

`migrate.sh` works on one server that holds both databases: `bootstrap` creates both, `up`
migrates both through the same `PGHOST`, and `db/roles.sql` connects to both. It was not changed.
With two servers, run `bootstrap` and `up` against each, leave the database that server does not
serve empty, give a password on each server only to the roles the gateway uses there
(`gatekeeper_ro` on the analytics server, the three others on the app server), and `seed` only the
analytics server. Targeting one database per server would need a change to `migrate.sh`,
`db/bootstrap.sql` and `db/roles.sql`.
