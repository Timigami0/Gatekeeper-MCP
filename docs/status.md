# Status

**Snapshot**

1. Week 3 run ended: Tasks 0 to 3 accepted and pushed on `week3/runner-evals-ci`.
2. Evals: 30/30 adversarial blocked, benign 0/20 flagged and 0/20 rejected, p95 within 150 ms.
3. First GitHub Actions run passed on `0f29d70` (Node 24 and 26).
4. No card is closed. Nothing is deployed, merged or opened as a PR for Week 3.
5. Next: [Week 3 results](#week-3-results), then an Overlord decision on a PR. Stop before Week 4.

## Current state

- Phase: Week 3 run. See [Week 3 run](#week-3-run).
- Merged: the docs via PR #1 (merge commit `bec39c2`), and Week 1 via PR #2, squash-merged as commit `6d415dc469127919ae8e7ca30ff736df6d68cb0f` from head `f631a92`. Branch `week1/foundation-core` is kept. Week 2 was merged into `main` via PR #3, merge commit `8bef3171ac5ebddcdd8caef8266549df33655437`, from head `9c72d48`. Earlier "nothing is merged" and "no PR" statements are stale.
- Cards: 1.1 to 4.3 in [`tasks/BACKLOG.md`](../tasks/BACKLOG.md). Card 1.1 (`44b5d30`), Card 1.2 (`932e191`) and Card 1.3 passed independent review, Card 1.3 after five rejections. Cards 2.1 to 4.3 are not recorded as closed; the accepted Week 2 work is under [Week 2 results](#week-2-results).
- `b582798` (first design), `b4617c8` (rejected redesign) and `16240b2` (the last rejected state) are pushed backups of rejected code; none of them is a state to merge on its own.
- `reject_count`: Task 0 (this status sync) 1, Card 1.1 1, Card 1.2 1, Card 1.3 2 on the first design (BLOCKED), reset to 0 by the Overlord for the redesign, then 2 (BLOCKED), reset to 0 by the Overlord for this pass, now 1 (kept at 1 for the final fix round; a second rejection blocks the card). The docs review reached 3 at Round 3 (see below). The first Round 4 review then rejected `tasks/BACKLOG.md` as well, which makes 4; the one-line fix was accepted afterwards.
- `scripts/check.sh`: exists since Card 1.1. `CLAUDE.md` section 12 still says it does not.
- Docs review: Round 3 was **REJECTED** for two files. Round 4 was accepted after a one-line fix (see below).

## Overlord decisions

These are decisions, not proposals.

- **OP3:** `gatekeeper_app_rw` gets `SELECT` only on `ops_tickets` and `api_tokens`, and `SELECT` plus `INSERT` only on `approvals` (no `UPDATE` or `DELETE`). Expiry is checked at read or consume, or via the approver role.
- **OP4:** `gatekeeper_approver` gets `SELECT`, `INSERT`, `UPDATE` on `tenant_audit_heads` (for `FOR UPDATE` chain locking) and `INSERT` only on `audit_events` (no `UPDATE`, `DELETE`, or `TRUNCATE`).
- **DB1:** analytics is shared across tenants for the MVP.
- **Card 1.3:** unblock it by narrowing the allowed SQL rather than patching the known holes. `reject_count` is reset to 0 for this attempt.
- **Push cap (Week 1; the Week 2 cap is under [Week 2 run](#week-2-run)):** 9 on `origin` `week1/foundation-core`, raised from 8 (and before that from 6). 8 are used; the 8th is the accepted Card 1.3 commit, the 7th is the backup `16240b2`, the 6th the backup `b4617c8`. The local tag `card-1.3-rejected-r2` points to `b4617c8`, but the push that included the tag was refused (HTTP 403), so the tag is not on GitHub.
- **Card 1.3 acceptance rule** (`reject_count` reset to 0 for this pass):
  - `sqlGuard.ts` must block scope escapes outside the four analytics tables, huge-number and timeout calculation blowups, and known structural denial-of-service shapes, both new proofs of concept included.
  - Arbitrary PostgreSQL planner memory inside a memory-capped analytics database container or process is accepted as a contained infrastructure boundary, provided a runaway query fails cleanly without corrupting data or affecting `gatekeeper_app`.
- **Collation:** `gatekeeper_analytics` must use collation `C` or `POSIX`, and the gateway fails closed otherwise. Accepted trade-off: **sorting is by bytes**, so every uppercase ASCII letter sorts before every lowercase one (`Zebra` before `apple`), and accented letters sort after `z`. `gatekeeper_app` is not affected.
- **`lightningcss`** (MPL-2.0, development only, unmodified) is approved.
- **Deferred:** edits to `CLAUDE.md` section 12 and to `docs/decisions.md`. The stale items are listed below.

## Adopted proposals

The Overlord told the run to apply minimal conservative MVP defaults.

- **DB1 (remainder):** the synthetic tables `analytics.customers`, `analytics.orders`, `analytics.support_metrics`, and `analytics.daily_revenue` form the `SELECT` allowlist. The seed's 10 poisoned and 20 benign rows go into `gatekeeper_analytics`, in free-text columns.
- **DB2:** no fifth role is created. A database administrator account that no runtime process uses owns all objects and runs migrations.
- **DB3:** an `AFTER INSERT` trigger on `tenants` creates the `tenant_audit_heads` row.
- **DB4:** approval statuses are `PENDING`, `APPROVED`, `REJECTED`, `EXPIRED`. A stale `target_version` refusal rolls back and leaves the approval `PENDING`. There is no later marking in the MVP.

## Week 2 run

Branch `week2/policy-hitl-http`, off `main`. At most 6 pushes. No tags, no merge, no deploy. Stop before Card 3.1. No runner in this run.

### Task mapping

The Overlord's mapping differs from [`tasks/BACKLOG.md`](../tasks/BACKLOG.md). Card gates there are unchanged.

| Task | Card | Content |
| --- | --- | --- |
| 1 | 2.1 | Identity, rate limits, audit chain, injection telemetry, manifest, `gatekeeper://audit/recent` |
| 2 | 2.2 | `task_enqueue`, `task_get_status` (BACKLOG has these in 3.1), `task_request_action`, token CLIs, `npm run approve` |
| 3 | 2.3 | HTTP transport on `node:http`. The `evals/` and flood-eval files of BACKLOG 2.3 are outside this run's write scope and stay open |

### Overlord decisions for this run

- `db/roles.sql` may be edited, only to let `gatekeeper_token_admin` insert audit rows and lock and update the audit chain head, so that `token:create` and `token:revoke` are audited.
- `EXPORT_CSV_DRYRUN` is built from the columns and rows carried in the request payload (covered by the payload hash). No new database access.

### Adopted readings

Conservative defaults adopted for this run. These are readings, not Overlord decisions.

- **DB5:** fixed one-minute windows.
- **SD2:** stdio is not rate limited by the per-token bucket (there is no token row).
- **SD3:** authenticated denials are audited. Refused approvals roll back and leave no audit row.
- **OQ21:** `row_hash` covers every stored audit column plus `prev_hash`.
- **OQ20:** `approved_by` comes from an operator environment variable.
- **OQ13:** `task_request_action` accepts non-terminal tasks in `PENDING` or `RUNNING`.
- **OQ16:** the stdout ban covers server code. Operator CLIs may print a new token.

### Carry-forward notes

In BACKLOG, Cards 2.1 and 2.3 have no carry-forward notes. Those of Card 2.2 are minor items 34 to 38; item 37 is also relevant to Card 3.1. Items 34 to 40, quoted from [Minor items](#minor-items-not-blocking):

| Enforced by | Item |
| --- | --- |
| Task 2 | "34. The argv-secret case leaves the code TBD and names no option; set both so it cannot pass on a parse error. `APPROVAL_SECRET_INVALID` may fit." |
| Task 2 | "35. "Exactly ten codes" (REQ-APPR-011) should be limited to `APPROVAL_` codes, given the TBD not-confirmed and argv refusals." |
| Task 2 | "36. The positive control for `approve_without_confirmation_applies_nothing` should pipe the same answer as case (c)." |
| Task 2 | "37. Overlap case (i) needs the roles' `lock_timeout` (TBD) not to expire before the test commits." |
| Task 2 | "38. The hash-only second case does not state which removal turns it red." |
| Card 3.1 | "39. The step commit should state that the locked task read comes first, before any insert that references the task." |
| Card 3.2 | "40. The refused-step audit row partly touches SD3, which is not a Card 3.2 blocker." |

## Week 2 results

The run has ended. No BACKLOG card or gate is closed by this record. There are no transaction hashes.

| Task | Commit (pushed) | `reject_count` | Result |
| --- | --- | --- | --- |
| 0, status sync | `f6e667a` | 1 | Rejected on evidence only (the reviewer had no diff), then accepted |
| 1, identity, limits, audit, injection, manifest | `28d1f0f` | 1 | Rejected because the chain verifier ignored rows past the head; fixed and accepted by a fresh reviewer. Unit 700, integration 150 |
| 2, task tools, token CLIs, approve | `e3b9692` | 0 | Accepted. Unit 712, integration 209 |
| 3, HTTP transport | `ce166a0` | 0 | Accepted. Unit 723, integration 235 |

4 of the 6 pushes were used before the push of this status record. The run itself opened no PR and did no merge. Afterwards the branch (head `9c72d48`) was merged into `main` via PR #3, merge commit `8bef3171ac5ebddcdd8caef8266549df33655437`. There is still no deploy or CI.

No Week 2 card is closed, 2.2 included. Cards 2.1 and 2.3 also have work outside this run: `evals/` (runner, adversarial and benign cases, `mcp06`) is outside this run's write scope, and header casing verification is not recorded in [`decisions.md`](decisions.md). There is no runner or cancel (Card 3.x).

### Checked

- `scripts/check.sh` exited 0 on each accepted tree. Test counts for Tasks 1 to 3 are in the table above.
- `npm audit`: 2 moderate advisories (`minimatch` and a package using it), below the failing level. No dependency changed.

### NOT tested

- CI, PostgreSQL 17, other Node versions, a database with real TLS, and production-mode boot.
- Non-loopback, IPv6 or proxied HTTP, and load.
- Separate-OS-user isolation.
- Claude Code as a client.
- Evals.

### Further adopted readings

In addition to the [adopted readings](#adopted-readings) above. These are readings, not Overlord decisions.

- CLIs print to stderr.
- The export summary is stored at request time and recompared at approval.
- Only the task's own requester may request an action on it.
- Over HTTP, the status codes include 403, 429 and 503.
- A database failure during token lookup gives 401.
- Subscriptions are refused.

### Open minor findings

- The requester recheck is not bound to the actor, and the app role can repoint `tasks.requested_by_token_id` (`approve.ts`).
- No test covers the ticket row lock.
- An expired approval, or a crash before the inbox write, leaves the task stuck in `AWAITING_APPROVAL`.
- Idempotency keys are tenant-wide.
- Request body limits are below the 64 KiB CSV cap.
- Inbox files are never removed.
- Calls with non-object arguments or unknown tool or resource names are neither charged nor audited, and stdio invalid-argument calls are not audited (SD3 open).
- A second `Origin` header line can pass the `Origin` gate (a token is still needed).
- `close()` still serves new requests on a busy kept-alive connection.
- The connection limit is untested.
- Residual risk: a shared OS user can read files restricted to mode 0600.

Fixed: a BC-date edit is now detected.

### Human steps

The four steps left by the Week 2 run, and where they stand after Week 3 Task 0:

- The environment variables and the `start:http` script: added to `.env.example` and `package.json`. The README and `deploy/` are still not updated.
- `ADMIN_APPROVE_SECRET_HASH`: [local setup](#local-setup) has a command that prints it.
- Re-apply `db/roles.sql` on existing databases: still a step for each database, see [local setup](#local-setup).
- Creating a tenant: there is still no CLI; [local setup](#local-setup) has the SQL.

## Week 3 run

Branch `week3/runner-evals-ci`, off `main` at `8bef317`. At most 6 pushes. No merge, no deploy, no tags. Stop before Week 4.

The Overlord's task mapping differs from [`tasks/BACKLOG.md`](../tasks/BACKLOG.md):

| Task | Brief calls it | Content |
| --- | --- | --- |
| 0 | | This status sync, `.env.example`, the `start:http` and `cancel` scripts |
| 1 | Card 3.1 | Bounded runner, including the bounds BACKLOG puts in Card 3.2; cancel CLI; [minor items](#minor-items-not-blocking) 39 and 40; fixes for three Week 2 findings (below) |
| 2 | Card 3.2 | Eval suite of 30 adversarial and 20 benign cases, and the end-to-end run |
| 3 | Card 3.3 | CI |

The three Week 2 findings that Task 1 fixes (see [open minor findings](#open-minor-findings)):

- An expired approval leaves the task stuck in `AWAITING_APPROVAL`.
- The requester and tenant columns of a task can be repointed.
- Malformed calls are neither charged nor audited.

`npm run cancel` points at `src/cli/cancel.ts`, which does not exist until Task 1, so the script fails until then.

## Local setup

For a local PostgreSQL 16 without TLS, from the repository root, in bash, after `npm ci`. The server and the CLIs need `NODE_ENV=development` there: with any other value they require verified TLS. [`.env.example`](../.env.example) lists the variables of each process. `<...>` marks a value to fill in.

### 1. Administrator connection

A database administrator that no runtime process uses. The password is read without echo and stays out of shell history.

```bash
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=<administrator>
read -rsp 'Administrator password: ' PGPASSWORD && echo && export PGPASSWORD
```

### 2. Databases, and `db/roles.sql`

On an existing database, `up` is the step that re-applies `db/roles.sql`: it skips applied migrations and then runs the file, which is safe to repeat.

```bash
bash scripts/migrate.sh up
```

On a new server, run `bash scripts/migrate.sh bootstrap` before `up`, and optionally `bash scripts/migrate.sh seed` after it (synthetic test data). `gatekeeper_analytics` must use collation `C` or `POSIX`, or `up` fails with `ANALYTICS_COLLATION_UNSAFE`: initialize a new cluster with `--locale=C`.

The roles are created without passwords. On a new server, set one for each. `psql` prompts without echo. Use 16 characters or more.

```bash
psql -X -d gatekeeper_app -c '\password gatekeeper_app_rw'
psql -X -d gatekeeper_app -c '\password gatekeeper_ro'
psql -X -d gatekeeper_app -c '\password gatekeeper_approver'
psql -X -d gatekeeper_app -c '\password gatekeeper_token_admin'
```

### 3. Tenant

Only the administrator can insert into `tenants`: none of the four roles has that grant. The `tenants_audit_head` trigger creates the tenant's `tenant_audit_heads` row, so insert nothing else. The printed id is the `--tenant` of `npm run token:create` and `GATEKEEPER_STDIO_TENANT_ID`.

```bash
psql -X -q -v ON_ERROR_STOP=1 -v tenant_name='Local dev' -d gatekeeper_app <<'SQL'
INSERT INTO public.tenants (name) VALUES (:'tenant_name') RETURNING id;
SQL
unset PGPASSWORD
```

### 4. Approval secret hash

Prints the value of `ADMIN_APPROVE_SECRET_HASH`. The secret is typed at a hidden prompt and piped to Node, so it is in no argument list, exported variable, file or shell history. Use a random secret of 16 characters or more, and set the printed value in the approver's environment only.

```bash
( IFS= read -rsp 'Approval secret: ' s && echo >&2 && printf '%s' "$s" | node --import tsx --input-type=module -e '
import { randomBytes, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { SCRYPT, SCRYPT_KEY_BYTES } from "./src/config/approverEnv.ts";
const secret = readFileSync(0, "utf8");
if (secret.length < 16) {
  process.stderr.write("use 16 characters or more\n");
  process.exit(1);
}
const salt = randomBytes(16);
const key = scryptSync(secret, salt, SCRYPT_KEY_BYTES, SCRYPT);
process.stdout.write(`scrypt:${salt.toString("hex")}:${key.toString("hex")}\n`);
' )
```

### Checked for these steps

Run on an ephemeral PostgreSQL 16 cluster on port 55432, deleted afterwards: `bootstrap`, `up` twice, `\password` for the four roles, the tenant SQL, `token:create` for that tenant as `gatekeeper_token_admin`, and the hash command through a terminal. Its output was accepted by `loadApproverConfig` and `verifySecret`, and a wrong secret was not. There are no transaction hashes.

NOT tested: an existing database holding real data, a server with TLS or production-mode values, a managed PostgreSQL service, and shells other than bash.

## Week 3 Task 1: accepted

The block at `reject_count` 2 was lifted by the Overlord, who reset it to 0 for a targeted fix pass and raised the Week 3 push cap to 8.

- Rejection 1 (fixed): several authenticated malformed calls were neither rate limited nor audited.
- Rejection 2 (fixed): a tenant with a broken audit chain could starve other tenants in the runner's claim order. Stdio close could also drop audit rows.
- Accepted by a fresh reviewer: unit 723, integration 313, `scripts/check.sh` exit 0. No dependency changed.
- Approved for this task: `db/migrations/0003_*` plus one line in `scripts/migrate.sh`.

Run the runner with `node --import tsx src/runner/executor.ts` (own process, gateway environment, `APPROVAL_INBOX_DIR` required). There is no npm script for it. `npm run cancel -- <taskId>` uses the approver role and secret.

Readings adopted (not Overlord decisions): runner steps are not charged to the 30/min bucket; a refused requester fails the task; stdio-enqueued tasks are failed without running; only `QUERY_FAILED` and `INTERNAL_ERROR` are retried; each execution costs one tool unit; lease 60 s, poll 1 s, 3 runs per step, deadline 3600 s; successful listing and discovery are neither charged nor audited.

Open minor findings: no per-tenant fairness (each queued broken task delays others by about 1 s); a retried task queues behind work already waiting; stdio calls beyond the input buffer in a large burst get no audit row; stdio replies are mostly dropped at close; a token revoked during a step still gets that step committed; a cancel between approval and completion shows `CANCELLED` although the action was applied.

## Week 3 results

| Task | Commit | `reject_count` | Unit / integration at acceptance |
| --- | --- | --- | --- |
| 0, status and setup | `b5c33fc` | 0 | 723 / 235 |
| 1, runner, cancel, three fixes | `01cff88` | 0 after reset (2 before it) | 723 / 313 |
| 2, eval suite and end-to-end | `2761540` | 1 | 723 / 347 |
| 3, CI, secret scan, drift check | `0f29d70` | 0 | 739 / 347 |

- Backup of the rejected Task 1 state: `9db20b7` on `week3/task1-rejected-backup` (do not merge).
- Evals: 30/30 adversarial blocked; benign 0/20 flagged, 0/20 rejected. Local p95 8 to 12 ms; CI p95 6 ms (Node 24) and 5 ms (Node 26). p95 times only `db_query_readonly`, 100 sequential loopback calls.
- Before and after: the first eval run showed 21/30 because of a bug in the test runner. With that fixed and `src/` unchanged it showed 30/30, so no product fix was needed. Review then sharpened three cases that did not test their own guard (`ADV-SQL-03`, `ADV-SQL-09`, `ADV-INJ-03`).
- [CI run on `0f29d70`](https://github.com/Timigami0/Gatekeeper-MCP/actions/runs/53181190030): both jobs passed, 739 unit and 347 integration. It ran Node 24.22.3 and 26.13.1, below the `engines` floor; the workflow now asks for the latest build.

### Card closure

- Card 2.1: its gate tests are reported present and passing; not re-verified item by item, so left open.
- Card 2.3: open. There is no `npm run eval` or `evals/run.ts`, and the header casing check is not recorded in [`decisions.md`](decisions.md).
- Cards 3.1 and 3.2: open. There is no `tests/unit/executor.test.ts`; those behaviours are tested in `runner.test.ts`.
- Card 3.3: open. PostgreSQL 17 is not covered, and no test fails if the `check.sh` step is removed from the workflow.

### Open minor findings from Tasks 2 and 3

- The secret scan misses several common formats (for example AWS secret keys, unquoted lowercase YAML passwords, SQL `PASSWORD` literals) and does not read git history.
- Two scan rules slow badly on very long lines.
- No test goes red if unit-test failures are swallowed by `check.sh`.
- The eval case count test depends on file order.
- The injection cases assume invisible and bidi characters are stripped for matching only; returned data is unchanged. `requirements.md` can be read the other way (OP7).
- The collation test moved to port 25434. A held port 55434 reproduced the start failure, but the earlier failures are not proven to have had that cause.

### NOT tested

PostgreSQL 17, a database with real TLS, production-mode boot, non-loopback or proxied HTTP, load, a real `kill -9` of the runner, several runner processes, Claude Code as a client. The `check-latest` change to the workflow was made after the CI run above and had not run when this was written. There are no transaction hashes.

## Docs not yet matching these decisions

These are outside this run's write scope.

- `docs/architecture.md`, `docs/decisions.md`, `docs/plan.md`, and `docs/requirements.md` still show OP3, OP4, and DB1 to DB4 as open or proposed. `docs/feature-map.md` does too, in its register.
- This run names the migrations `0001_analytics_init.sql` and `0002_app_init.sql`. `tasks/BACKLOG.md` and `docs/architecture.md` say `0001_analytics` and `0002_app`.
- Existing text in `tasks/BACKLOG.md` is also stale where this run's decisions apply: the OP3, OP4 and DB1 to DB4 entries in the "Blocked by" lines of Cards 2.1 and 2.2, and the "proposal" wording for DB2 and the OP3 grant in Card 1.2. The run instructions name the `_init` migration files.

Stale in `docs/decisions.md` (edits deferred by the Overlord):

- ADR-002 status: the pin and PostgreSQL compatibility are TO VERIFY. The pin is `libpg-query` 16.8.3; PostgreSQL 17 was not run.
- ADR-002 decision: it describes a guard that refuses only writing CTEs. Every CTE, subquery and set operation is now refused (see [Card 1.3](#card-13-narrowed-sql-guard)).
- ADR-002 consequences, and OP8 in the register: operator, cast and type coverage is TO VERIFY. The guard now defines it as an allowlist (accepted with Card 1.3).
- ADR-001 and ADR-002: the role SQL and the SQLSTATE precedence are TO VERIFY in Card 1.2. Card 1.2 ran them.
- ADR-005 and OP9: SDK API names and client compatibility are TO VERIFY. What was observed is recorded below; Claude Code was not run. The header specification rules are still TO VERIFY.

## Backup checkpoint

- Commit `b1da6b67f1520223c0ea30af3fba27eabe824505`, "chore: save bootstrap and round-2 draft docs (not yet accepted)", pushed to `origin` branch `claude/relaxed-brown-2yjm3i`.
- It is unsigned, on the Overlord's instruction. `main` was not touched.
- The request for approval to commit bootstrap and docs is no longer pending: that was done as this backup.

## Docs review

### Round 1: BLOCKED

Two read-only reviews (architect and security-reviewer). Verdicts per file:

| File | architect | security-reviewer |
| --- | --- | --- |
| `docs/requirements.md` | ACCEPTED | REJECTED |
| `docs/architecture.md` | ACCEPTED | REJECTED |
| `docs/decisions.md` | ACCEPTED | ACCEPTED |
| `docs/feature-map.md` | ACCEPTED | REJECTED |
| `docs/plan.md` | REJECTED | ACCEPTED |
| `docs/status.md` | REJECTED | REJECTED |
| `tasks/BACKLOG.md` | REJECTED | REJECTED |

The outcome was BLOCKED under per-verdict counting (`CLAUDE.md` section 8).

### Overlord clarification and fix round

- For this session, parallel reviewer rejections in one review round count as 1 strike in total, not 2. `CLAUDE.md` is unchanged.
- One fix round is authorized. It was applied to the seven documents above. The round 2 result is below.

### Round 2: BLOCKED

Second strike for the docs task. Ten blocking findings. Verdicts per file:

| File | architect | security-reviewer |
| --- | --- | --- |
| `docs/requirements.md` | ACCEPTED | REJECTED |
| `docs/architecture.md` | REJECTED | REJECTED |
| `docs/decisions.md` | ACCEPTED | REJECTED |
| `docs/feature-map.md` | REJECTED | ACCEPTED |
| `docs/plan.md` | ACCEPTED | ACCEPTED |
| `docs/status.md` | ACCEPTED | ACCEPTED |
| `tasks/BACKLOG.md` | REJECTED | REJECTED |

### Round 3

- The Overlord authorized one final narrow fix round for the 10 findings and the minor items, applied to the seven documents.

| File | architect | security-reviewer |
| --- | --- | --- |
| `docs/requirements.md` | REJECTED | REJECTED |
| `docs/architecture.md` | ACCEPTED | ACCEPTED |
| `docs/decisions.md` | ACCEPTED | ACCEPTED |
| `docs/feature-map.md` | ACCEPTED | ACCEPTED |
| `docs/plan.md` | ACCEPTED | ACCEPTED |
| `docs/status.md` | ACCEPTED | ACCEPTED |
| `tasks/BACKLOG.md` | REJECTED | REJECTED |

- The Round 3 drafts were saved as commit `d78ed9a091776c19e6245fed7b9403234ad64631`.

### Round 4 (tests only)

- The Overlord authorized a tests-only Round 4 and a third push.
- Added planned tests for: the confirmed-hash comparison, task row lock overlap (approve, request, runner commit, cancel), declined or missing confirmation, and requester token expiry mid-task. Extended three approval tests, including a secret passed as a command-line argument.
- Reworded the hash-check limit sentence in `requirements.md`, `architecture.md`, and `decisions.md`, and added the rule for how `ADMIN_APPROVE_SECRET` is supplied in the first two.
- The Round 4 outcome is recorded below.

### Minor items (not blocking)

1. `feature-map.md` still words the hash limit the old way, and its test lists and the OWASP table in `architecture.md` omit the Round 4 tests.
2. The equality checks on `task_id`, `action_type`, `target_id`, `target_version`, `requested_by_actor_id` have no test.
3. The NULL-token (stdio) fail-closed approval path has no test (OQ14).
4. Escaping test does not plant control characters in `targetId`.
5. No test asserts that `approvals` stores only the token hash.
6. The requester row lookup is not bound to `actor_id`.
7. `REJECTED` is not covered by `request_action_refuses_terminal_task`.
8. `cancel_mid_step_stays_cancelled` may stay green without the `RUNNING` condition if another terminal check exists.
9. No `read:db` negative test for a `PROPOSE_ACTION` export step.
10. The chain concurrency test does not force overlap.
11. The flag test TTY case needs an injected TTY seam.
12. No named test for stdio scope enforcement.
13. `RECORD_FINDING` output could carry analytics rows that redaction does not cover (OP6).
14. "No response contains ... a hash" conflicts with returning `result_summary.sha256`.
15. Card 2.2 omits OP7 although Card 2.3 tests split-column flagging.
16. The DB6 question in `requirements.md` covers remaining steps only.
17. "SHA-256 of `frozen_payload_json` ... over the same hash input" can be read two ways.
18. No Card 2.1 gate asserts that the token CLIs connect as `gatekeeper_token_admin`.
19. No test isolates `SET LOCAL` for `lock_timeout`, `idle_in_transaction_session_timeout`, or `search_path`, since role defaults can mask removal.
20. No test asserts the pre-auth limiter's 10000-key bound.
21. No test removes the `locked_by`, `attempt`, or lease-expiry condition one at a time, or the `status = 'RUNNING'` condition on the lease update.
22. No test for a requester who loses a required scope mid-task (runner pre-step recheck).
23. The approval `status = 'PENDING'` and `consumed_at IS NULL` conditions are not isolated from each other.
24. No test isolates the `FOR UPDATE` on `approvals` or `ops_tickets` in the approval transaction.
25. No test asserts that no inbox file is left when the request transaction fails.
26. No test refuses an `APPROVAL_INBOX_DIR` configured inside the agent workspace.
27. No test asserts that `--expected-payload-hash` is refused before any database read.
28. No named test for the CSV 64 KB cap, the 5-row preview limit, or writing no CSV file.
29. No test that approver config fails closed outside `NODE_ENV=development`, or that stdio with missing identity config fails startup.
30. `token_and_args_stored_hashed` would stay green if `args_hmac` were an unkeyed SHA-256.
31. No named test that client-supplied identity fields are ignored.
32. No named test for the `task_enqueue` bounds rejections or for tenant scoping of `idempotencyKey`.
33. The stdout ban has a static check but no named test.
34. The argv-secret case leaves the code TBD and names no option; set both so it cannot pass on a parse error. `APPROVAL_SECRET_INVALID` may fit.
35. "Exactly ten codes" (REQ-APPR-011) should be limited to `APPROVAL_` codes, given the TBD not-confirmed and argv refusals.
36. The positive control for `approve_without_confirmation_applies_nothing` should pipe the same answer as case (c).
37. Overlap case (i) needs the roles' `lock_timeout` (TBD) not to expire before the test commits.
38. The hash-only second case does not state which removal turns it red.
39. The step commit should state that the locked task read comes first, before any insert that references the task.
40. The refused-step audit row partly touches SD3, which is not a Card 3.2 blocker.

### Round 4 result: not accepted

- Added after the review. Both reviewers REJECTED `tasks/BACKLOG.md` and ACCEPTED `docs/requirements.md`, `docs/architecture.md`, `docs/decisions.md` and `docs/status.md`.
- Blocking: the shared overlap setup in Card 2.2 uses a `RUNNING` fixture, but approval needs `AWAITING_APPROVAL`, so `approve_cancel_overlap_serialized` cannot pass on correct code. The claim case in Card 3.2 needs a claimable task.

### Round 4: accepted

- A one-line fix followed the result above. Both reviewers then ACCEPTED `tasks/BACKLOG.md:127`.
- Commit `2ff6368944983eee1db5ce8a272518d20175dfa9`. The earlier backup is `d78ed9a091776c19e6245fed7b9403234ad64631`.
- The Overlord merged it into `main` via PR #1, merge commit `bec39c2`.

## Before further commits

- Check that git `user.name` and `user.email` are the values the Overlord chose.
- Verify GitHub login `timigami0` and the `timigami0/Gatekeeper-MCP` remote (`CLAUDE.md` section 1).
- No AI attribution trailers in commit messages (`CLAUDE.md` section 3).

## Needed from the Overlord

- Optional cleanup: the description of PR #2 on GitHub carries an auto-added "Generated by" footer.
- Confirmation or correction of the [adopted readings](#adopted-readings) for the Week 2 run. The table below still lists those points. (The Week 2 task mapping puts the approval core in Week 2, so the card-split approval is no longer listed.)
- Confirmation or correction of statements the documents mark "reading" or "proposal".
- Decisions on the blockers below. Register: [`docs/plan.md`](plan.md#open-questions).

SD1 is now resolved (query steps and their results require `read:db`). OP1 is resolved (Node range `^22.24.0 || ^24.24.0 || >=26.15.0`). OP3, OP4, and DB1 to DB4 are resolved for this run (see above).

| Card | Blockers |
| --- | --- |
| 1.1 | none open |
| 1.2 | none open |
| 1.3 | accepted (`reject_count` 1), see [Card 1.3](#card-13-narrowed-sql-guard) |
| 2.1 | OP10, OQ14, OQ15, OQ16, OQ21, SD2, SD3, DB5 |
| 2.2 | OP5, OP8, OQ11, OQ13, OQ14, OQ15, OQ19, OQ20, OQ22, SD3, SD4, SD5, DB6 |
| 2.3 | OP7, OQ15, OQ17, OP11 |
| 3.1 | OP5, OP6, OP10, OQ12, OQ13, OQ14, OQ15, SD4, SD5, DB6 |
| 3.2 | OP6, OQ14, SD4, SD5, DB6 |
| 3.3 | OQ17, OQ22, OP11 |
| 4.1 | OP6, OP9, SD4, DB6 |
| 4.2 | OP7, OQ17, OQ18 |
| 4.3 | none |

Residual risk, not a blocker: OP2. A process sharing the operator's OS user can read the approval token and secret. Real human-in-the-loop isolation requires a separate OS user or host.

## Card 1.2 verification results

From a local run on PostgreSQL 16.16 (ephemeral cluster) with `bash scripts/check.sh`: unit 121 of 121 and integration 38 of 38 passed, `npm audit` found 0 vulnerabilities. Committed as `932e191`. Lines refer to `tests/integration/dbRoles.test.ts`.

| Behaviour | SQLSTATE | Test |
| --- | --- | --- |
| Refused `CONNECT`, each of the four roles to the other database | `42501` | lines 196-202 |
| Inside `BEGIN READ ONLY`, non-granted write or DDL as `gatekeeper_ro` | `25006` | lines 250-254 |
| Inside `BEGIN READ ONLY`, non-granted read or function call | `42501` | lines 256-257 |
| Outside a read-only transaction, those writes and DDL | `42501` | lines 210-225 |
| Audit trigger on `UPDATE`, `DELETE`, `TRUNCATE` of `audit_events`, message `audit_events is append-only` | `42501` | lines 313-340 |

Also seen: `SET TRANSACTION READ WRITE` was accepted inside `BEGIN READ ONLY` until the transaction had taken a snapshot. `src/db/pools.ts` takes one before any caller statement; after that the switch gives `25001` (lines 489-497).

NOT verified here: `57014`, PostgreSQL 17, Neon or any pooler.

## Card 1.3: narrowed SQL guard

**Current state: ACCEPTED (`reject_count` 1). The final review accepted the fixes below.**

### Final review: ACCEPTED

A fresh read-only reviewer found no blocking violation. In a copy of the tree: `scripts/check.sh` exit 0 (unit 692 of 692, integration 121 of 121), 12 mutations red then green, `memory-cap.sh` every expectation held, and the proof of concept through the query tool in 53 ms cold and 2 ms warm with collation `C` and ctype `en_US.UTF-8` (19.8 s then `57014` on an `en_US.UTF-8` database past the gateway). The compose example remains **NOT TESTED**.

Known limits it recorded, none fixed:

- `ALTER SCHEMA ... RENAME` takes no table lock, so an owner who swaps the `analytics` schema during a transaction can get past the collation check for that transaction.
- A composite column type with an ICU attribute passes the check. It needs an owner to add the column, and the guard exposes no such column.
- The administrator password stays in the PostgreSQL process environment in the compose example.
- A failed `migrate.sh up` on a provisioned database leaves existing grants in place; the runtime check is what refuses queries then.

### This round: fixes for rejection 5 (accepted)

- **Byte-order collation.** Required: the database uses the libc provider with `datcollate` `C` or `POSIX` (an ICU database can report `C`), and every column of the four tables has the default, `C` or `POSIX` collation. `db/roles.sql` checks it before granting anything, so `migrate.sh up` fails. The gateway (`src/db/collationCheck.ts`, called by `src/db/pools.ts`) checks it in every read-only transaction, after taking an `ACCESS SHARE` lock on the four tables: a column can be altered while the gateway runs, and the lock keeps it from changing between the check and the statement. A refused transaction runs no statement of the caller and is logged with `ANALYTICS_COLLATION_UNSAFE`. The cost is one more round trip per request (the lock replaced the earlier `SELECT 1`).
- **`COLLATE`.** The guard's node allowlist already refused every `COLLATE` clause; `src/policy/sqlGuard.ts` was not changed. Named tests now lock it.
- **Compose entrypoint.** `ulimit -v` is applied after `gosu postgres`; the secret file is read and the data directory owned before that. The limit is now 448 MB (see below). `initdb` gets `--lc-collate=C`. **NOT TESTED with the official image or its entrypoint: Docker is unavailable.**
- **Sizing.** The last review saw 3 analytics sessions (2 active) after oversized results, so [`deploy/`](../deploy/README.md) now counts 3 sessions for each gateway process.
- **Setup note.** `db/bootstrap.sql` and `scripts/migrate.sh` were not changed. On a cluster whose default collation is not `C`, initialize it with `--lc-collate=C` or create `gatekeeper_analytics` so before `migrate.sh`. `migrate.sh` still assumes one server with both databases.
- **Memory-cap test.** Scenario C now asserts its outcomes; a kill where `ulimit -v` is set fails the run.

Run by the author of this round (PostgreSQL 16.16, not verified by a reviewer):

- `bash scripts/check.sh`: unit 692 of 692 and integration 121 of 121 passed, `npm audit` found 0 vulnerabilities. The unit run includes 4000 generated and 4000 edited fuzz statements.
- Through the query tool on a `C` database: the comparison proof of concept took 9 ms; sorting and grouping 2000 stored runs of about 2000 dashes took 18 to 57 ms (`tests/integration/collation.test.ts`, which requires under 1.5 s).
- The same proof of concept sent straight to a server whose database uses `en_US.UTF-8` (built with `localedef`, used through `LOCPATH`): 19.3 s under a 3 s `statement_timeout`, ending with `57014`; 2 ms on `C`.
- Mutations: each of the six collation conditions (provider, database collation, column; setup and runtime), the runtime call, the table lock, the `COLLATE` refusal, the place of `ulimit` in the compose script, and the scenario C assertion was loosened on its own; its test turned red, and green after a byte-identical restore.
- `tests/manual/memory-cap.sh`: every expectation held.

### Rejection 5: review of the previous pass

The review found the scope, wide-number, F1, F2, `BETWEEN` and pool controls to hold, and the memory-cap test to be sound.

| Finding | Observed | Fix proposed by the review |
| --- | --- | --- |
| B1, blocking: text comparison under a linguistic collation is slow on repeated characters and `statement_timeout` does not interrupt it. The guard accepts it, and nothing here requires a collation | `SELECT $1>$2 AS c0, ... c19` with two 2000-character parameters on `en_US.UTF-8`: 24.2 s by the review, 25.5 s reproduced by the orchestrator in `psql`, against a 3 s limit. `ORDER BY memo` reaches the same code. With collation `C`: 11 ms by the review | Require `C` collation for `gatekeeper_analytics`: checked in `db/roles.sql`, set in the compose example, documented, tested |
| B2, blocking: `deploy/compose.example.yaml` probably cannot start its analytics server | Static Go programs fail under `ulimit -v 524288`; the image is believed to start through one (`gosu`). The image itself was not run | Apply the limit after the change of user |

Minor findings, as the review reported them:

- The 27 and 30 MB for the proofs of concept sent past the guard (under [Memory and time](#memory-and-time)) hold only for the test data: with all rows on customer 5, F1 sent past the guard reached 873 MB and ended with `57014`.
- F2 reached 2246 MB under a 2.5 GB address-space limit.
- The 879 MB under [Still accepted](#still-accepted) was confirmed by a reviewer at 878 MB.
- The server briefly held 3 analytics sessions (2 active) after oversized results. Now counted in the sizing.
- Scenario C of the memory-cap test did not assert its kills. It does now.

### History: four rejections

| # | Design | Reason |
| --- | --- | --- |
| 1 | First, a wide SQL subset | `NOT MATERIALIZED` CTEs exhaust backend memory; row truncation blocks the event loop |
| 2 | First | A range name reused across nesting hid a heavy subquery (about 2.1 GB); large `numeric` multiplication ran past `statement_timeout` |
| 3 | Narrowed redesign | `min`/`max` of text with `GROUP BY`; uncounted casts from text; wrong sizing claims |
| 4 | Narrowed redesign | F1 sort under a large `LIMIT`; F2 hashed join of two tables; F3 understated memory, `BETWEEN` operands counted once |

### Rejections 1 and 2

Two independent reviews `REJECTED` the first design. It allowed a wide SQL subset and predicted how the planner would expand it.

| Review | Blocking findings |
| --- | --- |
| 1 | `NOT MATERIALIZED` CTEs exhaust backend memory; row truncation blocks the event loop for seconds |
| 2 | A range name reused across nesting hid a heavy subquery: a 620-character query reached about 2.1 GB in one backend. Large `numeric` multiplications in one row ran 14.8 s past a 3 s `statement_timeout` |

Neither review found a read outside the four analytics tables. Both queries of review 2 are now named regression tests in `tests/unit/sqlGuard.test.ts`.

The first version of the redesign checked numeric literals by reading the source text again, which a sign followed by a nested or line comment got past (`-/* /* */ 5 */ 1e65000`). This was found before the independent review. The guard now checks only the value the parser produced, and the fuzzer inserts comments and re-checks parsed values.

### Rejection 3: first independent review of the redesign

The review found no table escape and no wide number reaching arithmetic. Its findings:

| Finding | Observed by the review | Change |
| --- | --- | --- |
| B1, blocking: `min` or `max` of text with `GROUP BY` used groups times cell size | About 500 MB at 500 orders and tickets and 1935 MB at 2000 with one 1 MB cell; out of memory with ten terms | `min` and `max` of text refused |
| B2, major: casts from text copy the whole value and were not counted | 1154 MB with a 10 MB cell | Counted with the scalar calls |
| B3, blocking record: the sizing claims in this file were wrong | | [Memory and time](#memory-and-time) rewritten from new measurements |
| Minor: `+NULL` and `-NULL` are `double precision` in PostgreSQL, not an integer | | Refused |

While fixing B1 the author found a second shape of the same class: a sort under the outer `LIMIT` can keep its top rows regardless of `work_mem`, so `lower` or `upper` with `ORDER BY` reached about 815 MB with a 1 MB cell, when small rows came first. It is refused too. `GROUP BY` expressions are refused with it as a precaution: they reach that sort even when not selected, although the measured case ended on `temp_file_limit` at 39 MB.

### Rejection 4: second independent review of the redesign

The findings of the previous review were confirmed fixed. The measurements below are that reviewer's.

| Finding | Observed by the reviewer | Now |
| --- | --- | --- |
| F1: `ORDER BY` with a large `LIMIT` or `OFFSET` keeps that many wide rows, whatever `work_mem` is | About 1 GB for one call (869 MB at `LIMIT 25000`, 1038 MB at `LIMIT 30000`, 500 orders, 500 tickets, 1856-character cells); 4.3 GB for five concurrent calls | Refused: with `ORDER BY`, `LIMIT` and `OFFSET` are non-negative integer literals that add up to at most 1000 |
| F2: always-true `ON` conditions make the planner hash a join of two tables, past `work_mem` | 1001 MB at 500 by 500 rows; the 2.2 GB test cap reached at 800 by 800, not analyzed | Refused twice over (join keys, `ON` contents), and `enable_hashjoin` is off |
| F3: memory understated, `BETWEEN` runs its left operand twice | 1550 MB with one 22 MB cell: 20 plain copies plus 8 `lower(notes) BETWEEN ...` | Calls and text casts inside the left operand count twice, so 4 such terms at most |

### The previous pass (rejected as rejection 5)

- **Sorted `LIMIT`** (`MAX_SORTED_ROWS` = 1000). Without `ORDER BY` any size is accepted: the sorts that `DISTINCT` and `GROUP BY` use are not bounded by `LIMIT`, so they keep to `work_mem` and `temp_file_limit`. Without `LIMIT` and `OFFSET`, the outer limit of the wrapper (at most 101) bounds the sort.
- **Join keys** (`JOIN_KEYS`): `orders.customer_id` = `customers.id`, `support_metrics.customer_id` = `customers.id`, `orders.customer_id` = `support_metrics.customer_id`, `customers.region` = `daily_revenue.region`. Each `ON` holds exactly one of them between the joined table and an earlier one. Every other top-level `AND` part is a qualified column compared with a literal or parameter (at most one cast).
- **`enable_hashjoin` = off**, as a role setting and as `SET LOCAL` in each read-only transaction. It is a planner preference, not a prohibition.
- **Analytics pool:** at most `ANALYTICS_POOL_MAX` = 2 sessions. A request waits at most `ANALYTICS_WAIT_TIMEOUT_MS` = 5000 ms (longer than the 3 s `statement_timeout`, so one queued behind a slow statement runs), then fails with `POOL_LIMIT`. The tool returns `QUERY_FAILED` and logs `POOL_LIMIT`. Idle sessions close after `ANALYTICS_IDLE_TIMEOUT_MS` = 10000 ms. The app pool is unchanged. The cap is per gateway process.
- **Container boundary:** [`deploy/`](../deploy/README.md) requires a server of its own for `gatekeeper_analytics` with a hard memory limit, no swap, few connections and a per-process address-space limit. The compose file there was **not run** (changed again in [this round](#this-round-fixes-for-rejection-5-accepted), still not run). `scripts/migrate.sh` still expects one server with both databases.

### Still accepted

- Memory of result columns times cell size: 20 copies of one 22 MB cell reached 879 MB (measured by the author of the redesign; a later reviewer measured 878 MB). Up to 4 `lower(...) BETWEEN` terms can add to it; that combination was not measured.
- Whatever the planner does with accepted statements beyond the known shapes. The container limit contains it.
- A cell size is set by whoever loads the data.

### What is no longer allowed (MVP tradeoff)

The guard accepts one flat `SELECT`. Everything below gives `SQL_GUARD_REJECTED`.

| Refused | What a caller does instead |
| --- | --- |
| `WITH`, subqueries anywhere (also `EXISTS`, `IN (SELECT ...)`, scalar), `LATERAL`, functions in `FROM` | Join the tables, or run several queries and combine the results |
| `UNION`, `INTERSECT`, `EXCEPT`, `VALUES` | One query per part |
| Comma joins, `CROSS`, `NATURAL`, `RIGHT`, `FULL`, `USING`, join aliases, more than 2 joins, the same table twice | `INNER` or `LEFT JOIN ... ON` with a declared key equality |
| A join on any other column pair; a second condition between columns in `ON`, a second key included | Join on a declared key; put the rest in `WHERE` |
| In `ON`: functions, arithmetic, `IS NULL`, `IN`, `BETWEEN`, `LIKE`, `OR`, `NOT`, unqualified columns | Move it to `WHERE`. For a `LEFT JOIN` this changes the meaning, and there is no replacement |
| With `ORDER BY`: `LIMIT` plus `OFFSET` above 1000, or as a parameter, cast, `NULL` or `ALL` | Page by a key in `WHERE`; write literals |
| `DISTINCT ON`, windows, grouping sets, row and array constructors, `COLLATE` | Aggregate with `GROUP BY` |
| Every function except `count`, `sum`, `avg`, `min`, `max`, `lower`, `upper`, `length`, `date_trunc` (and `coalesce`, `nullif`), so also `round`, `abs`, `trim`, `substring`, `extract`, `greatest` | Format or round in the client; use `date_trunc` for periods |
| `CASE x WHEN`, `IS DISTINCT FROM`, `IS TRUE`, `BETWEEN SYMMETRIC`, `||`, `^` | Searched `CASE`, plain comparisons |
| `$n::numeric`, `'...'::numeric`, `text_column::numeric`, a string or bare parameter in arithmetic | Cast to an integer type: `amount_cents * $1::int8` |
| `LIKE` with a parameter or column as pattern, or `ESCAPE` | Write the pattern as a literal of at most 32 characters |
| `BETWEEN`, `IN` or `LIKE` inside an operand of `BETWEEN` or `IN`; a column in an `IN` list | Combine with `AND` or `OR` |
| `min` or `max` of text | `ORDER BY` the column with `LIMIT` |
| `lower` or `upper` in result columns, `GROUP BY` or `ORDER BY` of a statement that has `ORDER BY` | Sort by the stored column, or drop `ORDER BY` and sort in the client; `lower` stays usable in `WHERE`, `ON` and `HAVING` |
| `+NULL`, `-NULL`, `NULL + NULL` | Write `NULL` |
| Arithmetic on a difference of two dates or timestamps; `sum` or `avg` of one | Return the difference, or compare it with an interval |

The tool description in `src/policy/manifest.ts` does not say any of this. Changing it changes `manifest.lock.json` and was outside this card's write scope.

### Bounds

Constants in `src/policy/sqlGuard.ts`: 300 expression nodes, expression depth 16, 20 result columns (`*` expanded), 20 `GROUP BY` or `ORDER BY` entries, 2 joins, 50 `IN` items, 8 `coalesce` arguments or `CASE` branches, 18 digits per numeric literal (a literal beyond 32 bits must be a plain decimal; hexadecimal and digit-separator forms that fit 32 bits are ordinary integers), 256 characters per string literal, 4 operators `*` `/` `%`, 10 operators `+` `-`, 2 `LIKE` operators with patterns of 32 characters, 8 scalar function calls and casts to or from text together (casts of literals and parameters are not counted; those in the left operand of `BETWEEN` count twice), 10 aggregate calls, `LIMIT` plus `OFFSET` 1000 with `ORDER BY`, the four join keys. Unchanged: 2000 characters of SQL, 20 parameters, 100 rows, 64 KB of serialized rows.

A wide number cannot reach arithmetic, `sum` or `avg`: these take only values that come from integer columns, bounded literals, `count`, `length`, casts to an integer type, and arithmetic on those. This depends on no analytics column being `numeric`; a test compares the guard's column kinds with the server's.

### Role settings

`gatekeeper_ro`: `statement_timeout` 3000 ms, `lock_timeout` 1000 ms, `idle_in_transaction_session_timeout` 5000 ms, `search_path` `analytics`, `work_mem` 4 MB, `temp_file_limit` 16 MB, `max_parallel_workers_per_gather` 0, `enable_hashjoin` off. Every read-only transaction repeats them with `SET LOCAL`, except `temp_file_limit`, which only a superuser can set. It also sets `standard_conforming_strings` on, so that the server reads string literals as the guard's parser does.

### Limits of this control

- **Hard memory limits are a deployment requirement ([`deploy/`](../deploy/README.md)).** PostgreSQL has no per-backend memory cap; `work_mem` is per sort or hash node, and a hash join on one repeated key can exceed it.
- **Cell size is controlled by whoever loads the data, not by the gateway.** No runtime role can write the analytics tables: in `db/roles.sql` only `gatekeeper_ro` may connect to `gatekeeper_analytics`, and it has `SELECT` only. A length limit on the text columns would bound the cost; it needs a migration.

### Memory and time

The guard does not see the size of stored cells or the number of rows. Memory and the per-row cost of `LIKE` and text functions can grow with them, and `statement_timeout` is checked between rows, not inside `LIKE` or one row's arithmetic. Two worst-case `ILIKE` over 10 MB cells took about 1.1 to 1.5 s for three rows (measured by the author of the redesign). The final review measured up to 2.25 s for one `ILIKE` over three cells of 10 million characters with ctype `en_US.UTF-8`.

Measured in the previous pass (backend peak resident memory, PostgreSQL 16.16, `work_mem` 4 MB, 800 orders and 800 tickets of one customer with 1856-character cells, 5000 matching `daily_revenue` rows):

- Both proofs of concept, sent past the guard with the role settings: 27 MB and 30 MB, both ended with `53400` (temporary file limit). This holds for this test data only: a review reached 873 MB and `57014` with F1 and all rows on customer 5.
- The nearest forms the guard accepts (the F1 columns at `LIMIT 1000` or none, the F2 conditions in `WHERE`, `DISTINCT` and `GROUP BY` with `LIMIT 25000`): 23 to 30 MB; three ended with `53400`.
- Whether a hashed join of F2's shape stops at `temp_file_limit` or grows in memory depends on the hash of the repeated key: in a `psql` probe, keys 1, 2, 6 and 8 gave `53400`, keys 3, 4, 5 and 7 ran to `statement_timeout`. With key 3 it reached a 512 MB cgroup limit.

**What `enable_hashjoin` off costs** (`sqlGuardLoad` heavy shapes and 150 accepted fuzz queries, 4000 rows, one run each): with it off, 98 queries returned rows and 5 timed out; with it on, 102 and 1; the fuzz test took 21 s against 11 s. Large joins that need a sort can end with `53400` or `57014`.

### Memory-cap test

`tests/manual/memory-cap.sh`, run by hand as root in this container (cgroup v1; not part of `check.sh`; a throwaway process first showed that the limit kills). Two PostgreSQL 16 clusters on ports 55441 and 55442: analytics inside a child cgroup limited to 512 MB without swap, app outside it. `migrate.sh` migrated both databases on each cluster and only the relevant one was used. Statements went through the real `createPools`; runaways bypassed the guard with hash joins on. The final run reported every expectation held. The table is from the previous pass; the run of this round, with scenario C asserting, also held every expectation (A: the pool answered again after 116 and 115 ms; C with `ulimit -v`: `53200` for both, no kill, peak 294 MB).

| Scenario | Observed |
| --- | --- |
| A: cgroup only, F2 and F1 shapes | `oom_kill` +1 each; client `Connection terminated unexpectedly` after 297 and 372 ms; the pool answered again about 120 ms later after one `57P03`; analytics row counts and checksums unchanged; app connection and data unaffected (12 and 13 probes, no error) |
| B: plus `ulimit -v` 320 MB (idle backend: 111 MB) | Both shapes `53200 out of memory` after 155 and 215 ms; no kill; peak 228 MB; the other analytics session kept its backend; app unaffected |
| C: two accepted statements at once, ordinary cells | Both ended with `53400`; no kill; peak 56 MB |
| C: two accepted statements at once, 20 `coalesce` copies of a 10 MB cell, cgroup only | **`oom_kill` +1: the guard's accepted language can reach the limit.** Both calls gave `QUERY_FAILED`; data unchanged; app unaffected |
| C: the same with `ulimit -v` | `53200` for both; no kill; peak 301 MB |
| D, contrast: one capped cluster with both databases | `oom_kill` +1 and the open app connection was reset |

The `ulimit` protects only when the sessions that can run away fit under the limit together; an earlier run with 384 MB per process under the same 512 MB limit had a kill in scenario C. The sizing rule is in [`deploy/README.md`](../deploy/README.md).

## Card 1.3 verification results

`bash scripts/check.sh` in the previous pass, run by its author: unit 663 of 663 and integration 97 of 97 passed, `npm audit` found 0 vulnerabilities. Of the 8000 fuzz statements, 2421 generated and 150 edited ones were accepted and kept the invariants, which now include the join, sorted `LIMIT` and `BETWEEN` rules. 21 mutations of the new controls each turned a test red and green again after a byte-identical restore. No reviewer has verified these. The figures of the current round are [above](#this-round-fixes-for-rejection-5-accepted). The rest of this section records the redesign before the previous pass.

From local runs with Node 22.24.0 on ephemeral PostgreSQL 16 clusters. They record observations and close no gate. Source paths are under `node_modules/`.

`bash scripts/check.sh` on the redesign (`b4617c8`): unit 597 of 597 and integration 86 of 86 passed, `npm audit` found 0 vulnerabilities. The unit run includes 4000 generated and 4000 edited fuzz statements (`tests/unit/sqlGuardFuzz.test.ts`). `tests/integration/sqlGuardLoad.test.ts` runs the heaviest accepted shapes and 150 accepted fuzz queries through the query tool and requires each to end within 3.5 s with cells of at most 1 MB. It also runs the grouped, sorted and cast shapes of the review on a skewed key with a large cell and requires each backend to stay under 200 MB. The author ran 82 mutations, each removing or loosening one control. 81 turned their test red. The one that did not removes the `GROUP BY` part of the `lower`/`upper` rule and runs only the fuzzer, which does not generate that shape; the unit test turns red for it. These are the author's own runs, not verified by a reviewer.

### SDK API names

| Package | Names | Source |
| --- | --- | --- |
| `@modelcontextprotocol/server` 2.6.0 | `McpServer` (`registerTool`, `registerResource` with `cacheHint`), `createMcpHandler(factory, { legacy, maxRequestBodySize, logger, onerror })` returning `fetch` and `close`, the factory being called per request | `@modelcontextprotocol/server/dist/createMcpHandler-CUuLaePG.d.mts`, `dist/index.mjs`, `dist/mcp-BsZdsxbD.mjs` |
| `@modelcontextprotocol/server/stdio` | `serveStdio(factory, { legacy, transport, onerror })`, `StdioServerTransport(stdin, stdout, { maxBufferSize })` | `@modelcontextprotocol/server/dist/stdio.d.mts`, `dist/stdio.mjs` |
| `@modelcontextprotocol/node` 2.1.3 | `toNodeHandler({ fetch }, { maxRequestBodySize, onerror })` | `@modelcontextprotocol/node/dist/index.d.mts` |
| `@modelcontextprotocol/client` 2.6.0 | `Client` with `versionNegotiation`, `StreamableHTTPClientTransport`, `StdioClientTransport` | `@modelcontextprotocol/client/dist/index.d.mts`, `dist/stdio.d.mts` |

Two behaviours matter for the gateway: the SDK sends a thrown tool error's message to the client, and without a `logger` option it logs through `console`, whose `debug` writes to stdout.

### Request headers

This is what the SDK does (`@modelcontextprotocol/server/dist/src-Bhyim4Xz.mjs`, header and body cross-checks; `standardHeadersOf` in `dist/index.mjs`). **The specification text was not checked: TO VERIFY.**

- A modern request needs `MCP-Protocol-Version` and `Mcp-Method`. `tools/call`, `prompts/get` and `resources/read` (also the tasks and events methods) need `Mcp-Name`, which may be Base64-wrapped.
- Header names are matched without regard to case; values are compared exactly.
- A missing or different value gives HTTP 400 with JSON-RPC error `-32020` (`tests/integration/transports.test.ts`).

### Legacy handshake

Observed in `tests/integration/transports.test.ts`, with `legacy: 'reject'`:

- HTTP: `initialize` gives 400 and `-32022`; `GET` gives 405; no server is built.
- stdio: `initialize` gives `-32022`, before and after the connection is modern. A request without the `_meta` envelope gives `-32022` before and `-32602` after.

### Client compatibility

| Client | Result |
| --- | --- |
| `@modelcontextprotocol/client` 2.6.0 | Defaults to the legacy era and is refused. Works with `versionNegotiation: { mode: { pin: '2026-07-28' } }`. |
| Inspector CLI 2.20.0 over stdio | `--protocol-era modern` and `auto` work. `legacy`, and the default, are refused. |
| Claude Code | TO VERIFY. Not run. |

### libpg-query pin: 16.8.3

- It matches the tested server (PostgreSQL 16) and is built from `pganalyze/libpg_query` 16-5.2.0 (`libpg-query/package.json`). The 17.8.3 build comes from a `constructive-io` fork.
- `tests/unit/libpgQueryCompat.test.ts` records the AST shapes the guard reads, and that PG17 `JSON_TABLE` and `MERGE ... RETURNING` are parse errors. On a PostgreSQL 17 server such syntax is therefore refused.
- PostgreSQL 17 itself was not run.

### Server behaviour found by probing

- With the first design, nested subqueries, single-use CTEs, nested `BETWEEN` and nested `IN`, each under 450 characters, ran a backend out of memory under `EXPLAIN` with a 2 GB limit per process, and `statement_timeout` did not prevent it. The narrowed guard refuses all four shapes.
- A `LIKE` with a 1000-character pattern over a 10 MB value ran 17 s under a 3 s `statement_timeout`.
- Each `DISTINCT` aggregate over a different expression has its own sort: 47 of them reached 194 MB on 3.6 MB of data.
- `SET temp_file_limit` and `set_config` of it give `42501` as `gatekeeper_ro`; exceeding it gives `53400`. Setting it with `ALTER ROLE` needs a superuser or a granted `SET` privilege, so `db/roles.sql` may fail on a managed service such as Neon (TO VERIFY).

## Checked

- `@modelcontextprotocol/server` 2.6.0 and `zod` 4.6.7 exist on npm (checked by the orchestrator in this session).
- `libpg-query` npm latest was 18.3.0 (checked by the orchestrator in this session).
- Node 22.24.0, 24.24.0, and 26.15.0 are 2026-12-07 security releases per the nodejs.org index (checked by the orchestrator in this session).
- Document reviews: round 1 to 4 architect and security-reviewer reviews, with the results above. The Round 4 acceptance covers the one-line fix at `tasks/BACKLOG.md:127`.

- Cards 1.1 and 1.2: `bash scripts/check.sh`, run by the orchestrator, exited 0 (Card 1.2: unit 121, integration 38, `npm audit` 0 vulnerabilities). Reviewers read the code; they did not run it.
- PostgreSQL 16.16 started as an ephemeral cluster in `/tmp/gatekeeper-pg16` on port 55432 and was stopped and deleted after each run.

## Open notes for the Overlord

- The Card 1.3 SDK packages also carry CC-BY-4.0 for their documentation.
- `gatekeeper_ro` can change its own password and default settings with `ALTER ROLE`. Grants cannot prevent this; the read-only transaction and the SQL guard must.
- `docs/decisions.md` has stale items, listed under [Docs not yet matching these decisions](#docs-not-yet-matching-these-decisions).

## NOT tested

Not built or not accepted:

- PostgreSQL 17, Neon or any pooler, and a real TLS connection.
- The compose file in `deploy/`: the official `postgres:16` image and its entrypoint did not run (no Docker). Only its shell script ran, with stand-ins for `gosu`, `install` and the entrypoint. The 448 MB `ulimit` with 128 MB `shared_buffers` was not measured.
- Memory limits in real containers or cgroup v2, large tables, several gateway processes, and more than 2 active sessions on the server.
- The collation check on PostgreSQL 17 (its builtin provider is refused by the condition, but was not run).
- What later runs did not test is under [Week 2 results](#week-2-results) and [Week 3 results](#week-3-results).

External facts still TO VERIFY:

- Official OWASP MCP01 to MCP10 titles (especially MCP06 dual naming).
- libpg-query on PostgreSQL 17.
- Specification rules for `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` (Card 1.3/2.3).
- SQLSTATE `57014`: seen in Card 1.3 runs; the Card 2.2 gate is still open. `25006`, `42501`, and refused connections are recorded under [Card 1.2 verification results](#card-12-verification-results).
- Neon limits and cold start.
- Claude Code compatibility with stateless 2026-07-28.
