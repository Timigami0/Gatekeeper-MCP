# Memory limit for gatekeeper_analytics (example)

PostgreSQL has no per-backend memory limit. The SQL guard refuses the shapes known to use much
memory; anything the planner does beyond them is contained by the limits below. They are a
condition of running the gateway, not an extra.

**Status: [`compose.example.yaml`](compose.example.yaml) was NOT RUN.** The mechanisms were run
without containers, with a cgroup and `ulimit -v`, by `tests/manual/memory-cap.sh` (results in
[`docs/status.md`](../docs/status.md)).

## What is required

| Limit | Why |
| --- | --- |
| A server of its own for `gatekeeper_analytics`, in its own container or process tree | See below |
| A hard memory limit on it, swap disabled | A runaway query cannot take the host's memory |
| `ulimit -v` per process, below that limit | A runaway backend fails with SQLSTATE `53200` and the other sessions continue |
| Low `max_connections` | The sizing below counts sessions. The gateway opens at most 2 |

**`gatekeeper_app` must not share the server.** When the kernel kills one backend for memory, the
postmaster ends every session of that server and recovers. Uncommitted work of all of them is
lost and clients see reset connections.

## Sizing

`ulimit -v` counts address space, shared memory included. The per-process limit prevents a kernel
kill only if all sessions that can run away at once fit:

    sessions x (ulimit -v - address space of an idle backend) + shared memory + other processes < container limit

An idle backend had 111 MB of address space with `shared_buffers` of 32 MB (PostgreSQL 16.16).
The example assumes about 207 MB with 128 MB, which was not measured: measure it
(`VmSize` in `/proc/<pid>/status`). Two sessions then give 2 x (512 - 207) + 128 + about 100 =
838 MB, under 1 GB. More gateway processes mean more sessions: lower `ulimit -v` or raise the
container limit. Loading data and maintenance run under the same limit.

## scripts/migrate.sh

`migrate.sh` works on one server that holds both databases: `bootstrap` creates both, `up`
migrates both through the same `PGHOST`, and `db/roles.sql` connects to both. It was not changed.
With two servers, run `bootstrap` and `up` against each, leave the database that server does not
serve empty, give a password on each server only to the roles the gateway uses there
(`gatekeeper_ro` on the analytics server, the three others on the app server), and `seed` only the
analytics server. Targeting one database per server would need a change to `migrate.sh`,
`db/bootstrap.sql` and `db/roles.sql`.
