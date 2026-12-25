# Status

**Snapshot (Card 1.3 redesign: BLOCKED)**

1. Task 0, Card 1.1 (`44b5d30`) and Card 1.2 (`932e191`) are accepted and pushed to `week1/foundation-core`.
2. **Card 1.3 is BLOCKED (`reject_count` 2 on the redesign).** Two independent reviews rejected the narrowed SQL guard for memory use. Neither found a read outside the four analytics tables or a wide number reaching arithmetic. The branch must not be merged past `932e191`.
3. The last commit on the branch before the redesign, `b582798`, is an unreviewed backup of the rejected code.
4. Card 2.1 is not started. Nothing is merged or deployed.

## Current state

- Phase: Week 1 build. The docs were merged into `main` by the Overlord via PR #1 (merge commit `bec39c2`).
- Cards: 1.1 to 4.3 in [`tasks/BACKLOG.md`](../tasks/BACKLOG.md). Cards 1.1 and 1.2 passed independent review. Card 1.3 is redesigned and BLOCKED. Cards 2.1 to 4.3 are not started.
- `reject_count`: Task 0 (this status sync) 1, Card 1.1 1, Card 1.2 1, Card 1.3 2 on the first design (BLOCKED), reset to 0 by the Overlord for the redesign, now 2 (BLOCKED). The docs review reached 3 at Round 3 (see below). The first Round 4 review then rejected `tasks/BACKLOG.md` as well, which makes 4; the one-line fix was accepted afterwards.
- `scripts/check.sh`: exists since Card 1.1. `CLAUDE.md` section 12 still says it does not.
- Docs review: Round 3 was **REJECTED** for two files. Round 4 was accepted after a one-line fix (see below).

## Overlord decisions

These are decisions, not proposals.

- **OP3:** `gatekeeper_app_rw` gets `SELECT` only on `ops_tickets` and `api_tokens`, and `SELECT` plus `INSERT` only on `approvals` (no `UPDATE` or `DELETE`). Expiry is checked at read or consume, or via the approver role.
- **OP4:** `gatekeeper_approver` gets `SELECT`, `INSERT`, `UPDATE` on `tenant_audit_heads` (for `FOR UPDATE` chain locking) and `INSERT` only on `audit_events` (no `UPDATE`, `DELETE`, or `TRUNCATE`).
- **DB1:** analytics is shared across tenants for the MVP.
- **Card 1.3:** unblock it by narrowing the allowed SQL rather than patching the known holes. `reject_count` is reset to 0 for this attempt.
- **Push cap:** 8 on `origin` `week1/foundation-core`, raised from 6.
- **`lightningcss`** (MPL-2.0, development only, unmodified) is approved.
- **Deferred:** edits to `CLAUDE.md` section 12 and to `docs/decisions.md`. The stale items are listed below.

## Adopted proposals

The Overlord told the run to apply minimal conservative MVP defaults.

- **DB1 (remainder):** the synthetic tables `analytics.customers`, `analytics.orders`, `analytics.support_metrics`, and `analytics.daily_revenue` form the `SELECT` allowlist. The seed's 10 poisoned and 20 benign rows go into `gatekeeper_analytics`, in free-text columns.
- **DB2:** no fifth role is created. A database administrator account that no runtime process uses owns all objects and runs migrations.
- **DB3:** an `AFTER INSERT` trigger on `tenants` creates the `tenant_audit_heads` row.
- **DB4:** approval statuses are `PENDING`, `APPROVED`, `REJECTED`, `EXPIRED`. A stale `target_version` refusal rolls back and leaves the approval `PENDING`. There is no later marking in the MVP.

## Docs not yet matching these decisions

These are outside this run's write scope.

- `docs/architecture.md`, `docs/decisions.md`, `docs/plan.md`, and `docs/requirements.md` still show OP3, OP4, and DB1 to DB4 as open or proposed. `docs/feature-map.md` does too, in its register.
- This run names the migrations `0001_analytics_init.sql` and `0002_app_init.sql`. `tasks/BACKLOG.md` and `docs/architecture.md` say `0001_analytics` and `0002_app`.
- Existing text in `tasks/BACKLOG.md` is also stale where this run's decisions apply: the "No card has started" line, the OP3, OP4 and DB1 to DB4 entries in the "Blocked by" lines of Cards 2.1 and 2.2, and the "proposal" wording for DB2 and the OP3 grant in Card 1.2. The run instructions name the `_init` migration files.

Stale in `docs/decisions.md` (edits deferred by the Overlord):

- ADR-002 status: the pin and PostgreSQL compatibility are TO VERIFY. The pin is `libpg-query` 16.8.3; PostgreSQL 17 was not run.
- ADR-002 decision: it describes a guard that refuses only writing CTEs. Every CTE, subquery and set operation is now refused (see [Card 1.3](#card-13-narrowed-sql-guard)).
- ADR-002 consequences, and OP8 in the register: operator, cast and type coverage is TO VERIFY. The guard now defines it as an allowlist (not yet accepted).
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

- Approval of the proposed card split, which puts the approval core in Week 2 (Card 2.2).
- Confirmation or correction of statements the documents mark "reading" or "proposal".
- Decisions on the blockers below. Register: [`docs/plan.md`](plan.md#open-questions).

SD1 is now resolved (query steps and their results require `read:db`). OP1 is resolved (Node range `^22.24.0 || ^24.24.0 || >=26.15.0`). OP3, OP4, and DB1 to DB4 are resolved for this run (see above).

| Card | Blockers |
| --- | --- |
| 1.1 | none open |
| 1.2 | none open |
| 1.3 | **BLOCKED**, see [Card 1.3](#card-13-narrowed-sql-guard) |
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

Also seen: `SET TRANSACTION READ WRITE` was accepted inside `BEGIN READ ONLY` until the transaction had taken a snapshot. `src/db/pools.ts` takes one before any caller statement; after that the switch gives `25001` (lines 453-461).

NOT verified here: `57014`, PostgreSQL 17, Neon or any pooler.

## Card 1.3: narrowed SQL guard

**Review outcome: BLOCKED. The redesign was REJECTED twice (`reject_count` 2).**

### Earlier rejections

Two independent reviews `REJECTED` the first design. It allowed a wide SQL subset and predicted how the planner would expand it.

| Review | Blocking findings |
| --- | --- |
| 1 | `NOT MATERIALIZED` CTEs exhaust backend memory; row truncation blocks the event loop for seconds |
| 2 | A range name reused across nesting hid a heavy subquery: a 620-character query reached about 2.1 GB in one backend. Large `numeric` multiplications in one row ran 14.8 s past a 3 s `statement_timeout` |

Neither review found a read outside the four analytics tables. Both queries of review 2 are now named regression tests in `tests/unit/sqlGuard.test.ts`.

The first version of the redesign checked numeric literals by reading the source text again, which a sign followed by a nested or line comment got past (`-/* /* */ 5 */ 1e65000`). This was found before the independent review. The guard now checks only the value the parser produced, and the fuzzer inserts comments and re-checks parsed values.

### First independent review of the redesign: REJECTED

The review found no table escape and no wide number reaching arithmetic. Its findings:

| Finding | Observed by the review | Change |
| --- | --- | --- |
| B1, blocking: `min` or `max` of text with `GROUP BY` used groups times cell size | About 500 MB at 500 orders and tickets and 1935 MB at 2000 with one 1 MB cell; out of memory with ten terms | `min` and `max` of text refused |
| B2, major: casts from text copy the whole value and were not counted | 1154 MB with a 10 MB cell | Counted with the scalar calls |
| B3, blocking record: the sizing claims in this file were wrong | | [Memory and time](#memory-and-time) rewritten from new measurements |
| Minor: `+NULL` and `-NULL` are `double precision` in PostgreSQL, not an integer | | Refused |

While fixing B1 the author found a second shape of the same class: a sort under the outer `LIMIT` can keep its top rows regardless of `work_mem`, so `lower` or `upper` with `ORDER BY` reached about 815 MB with a 1 MB cell, when small rows came first. It is refused too. `GROUP BY` expressions are refused with it as a precaution: they reach that sort even when not selected, although the measured case ended on `temp_file_limit` at 39 MB.

### Second independent review of the redesign: REJECTED

The findings of the first review were confirmed fixed. These are new and **open**: no code was changed after this review. The orchestrator confirmed that the guard accepts F1 and F2; the measurements are the reviewer's.

| Finding | Observed by the review | Proposed fix (tried by the review in a copy, not applied) |
| --- | --- | --- |
| F1, blocking: `ORDER BY` with a large inner `LIMIT` or `OFFSET` keeps that many wide rows in memory, whatever `work_mem` is | 869 MB at `LIMIT 25000` and 1038 MB at `LIMIT 30000`, with 500 orders, 500 tickets and 1856-character text cells; five concurrent calls used 4.3 GB | With `ORDER BY`, allow only small literal `LIMIT` and `OFFSET` |
| F2, blocking: always-true `ON` conditions make the planner hash a join of two tables on the inner side, which ignores `work_mem` | 1001 MB at 500 by 500 rows; out of memory at 2.2 GB at 800 by 800, not analyzed | `enable_hashjoin = off` in the role settings and `SET LOCAL` |
| F3, blocking record: [Memory and time](#memory-and-time) understated the cost | 1550 MB with one 22 MB cell: 20 plain copies plus 8 `lower(notes) BETWEEN ...`, since `BETWEEN` runs its left operand twice | Corrected below; count `BETWEEN` operands twice |

**Root cause:** every rejection of the guard except the wide-number one is the same problem. PostgreSQL has no per-backend memory limit, some operators ignore `work_mem`, and the planner chooses them from data the guard cannot see. A syntax allowlist can remove known shapes but cannot prove that none is left.

### What is no longer allowed (MVP tradeoff)

The guard accepts one flat `SELECT`. Everything below gives `SQL_GUARD_REJECTED`.

| Refused | What a caller does instead |
| --- | --- |
| `WITH`, subqueries anywhere (also `EXISTS`, `IN (SELECT ...)`, scalar), `LATERAL`, functions in `FROM` | Join the tables, or run several queries and combine the results |
| `UNION`, `INTERSECT`, `EXCEPT`, `VALUES` | One query per part |
| Comma joins, `CROSS`, `NATURAL`, `RIGHT`, `FULL`, `USING`, join aliases, more than 2 joins, the same table twice | `INNER` or `LEFT JOIN ... ON` with an equality of a column of the new table and one of an earlier table |
| `ON` conditions without that equality as a top-level `AND` part | Add the equality; keep other conditions beside it |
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

Constants in `src/policy/sqlGuard.ts`: 300 expression nodes, expression depth 16, 20 result columns (`*` expanded), 20 `GROUP BY` or `ORDER BY` entries, 2 joins, 50 `IN` items, 8 `coalesce` arguments or `CASE` branches, 18 digits per numeric literal (a literal beyond 32 bits must be a plain decimal; hexadecimal and digit-separator forms that fit 32 bits are ordinary integers), 256 characters per string literal, 4 operators `*` `/` `%`, 10 operators `+` `-`, 2 `LIKE` operators with patterns of 32 characters, 8 scalar function calls and casts to or from text together (casts of literals and parameters are not counted), 10 aggregate calls. Unchanged: 2000 characters of SQL, 20 parameters, 100 rows, 64 KB of serialized rows.

A wide number cannot reach arithmetic, `sum` or `avg`: these take only values that come from integer columns, bounded literals, `count`, `length`, casts to an integer type, and arithmetic on those. This depends on no analytics column being `numeric`; a test compares the guard's column kinds with the server's.

### Role settings

`gatekeeper_ro`: `statement_timeout` 3000 ms, `lock_timeout` 1000 ms, `idle_in_transaction_session_timeout` 5000 ms, `search_path` `analytics`, `work_mem` 4 MB, `temp_file_limit` 16 MB, `max_parallel_workers_per_gather` 0. Every read-only transaction repeats them with `SET LOCAL`, except `temp_file_limit`, which only a superuser can set. It also sets `standard_conforming_strings` on, so that the server reads string literals as the guard's parser does.

### Limits of this control

- **Hard memory limits against denial of service still require operating-system or container cgroups in deployment.** PostgreSQL has no per-backend memory cap; `work_mem` is per sort or hash node, and a hash join on one repeated key can exceed it.
- **Cell size is controlled by whoever loads the data, not by the gateway.** No runtime role can write the analytics tables: in `db/roles.sql` only `gatekeeper_ro` may connect to `gatekeeper_analytics`, and it has `SELECT` only. A length limit on the text columns would bound the cost; it needs a migration.

### Memory and time

The guard does not see the size of stored cells or the number of rows. Memory and the per-row cost of `LIKE` and text functions can grow with them, and `statement_timeout` is checked between rows, not inside `LIKE` or one row's arithmetic.

Measured as backend peak resident memory (shared buffers touched included) on a local PostgreSQL 16 cluster, locale `C`, encoding `UTF8`, `work_mem` 4 MB:

| Data | Shapes | Largest |
| --- | --- | --- |
| One customer owning 500 or 4000 orders and as many tickets, one 1 MB cell, compressible or random | Accepted `count(DISTINCT)` of text and of `lower`, `GROUP BY` and `DISTINCT` on text and on `lower`, `ORDER BY` text, joins with extra text conditions, `coalesce` and `CASE` returning text, `FILTER` | 109 MB (the same with a 10-character cell, so it follows the join) |
| 2000 more orders and tickets for one customer, a 1 MB space-padded `notes` in every customer row, `memo` and `comment` of 1500 characters; 279 statements accepted by the guard from a random generator over 5 minutes | Grouped and ungrouped | 112 MB |
| One row with two 10 MB cells | Comparisons, `IS NOT NULL`, `coalesce`, `CASE`, `nullif`, `IN`, `BETWEEN`, each repeated up to the node or length cap | 58 MB |
| 4001 orders and tickets for one customer whose `notes` and `name` are 10 MB | 19 plain copies of the cell, sorted | 390 MB |
| Same, or a single row with such cells | 8 `lower` calls in result columns, no `ORDER BY` | 333 MB |
| Same | 8 casts to text | 179 MB |
| A single row with two 10 MB cells | 20 result columns: 8 `coalesce` and 12 plain copies | 419 MB |
| One row with a 22 MB cell | 20 copies of the cell through `coalesce` | 879 MB |

- **What still grows:** result columns times cell size. The column cap is 20, and work in `WHERE` adds to it: the second review measured about 70 copies of the largest cell.
- Memory also grows with table size where PostgreSQL ignores `work_mem`: a hash join can hold its whole inner side, which may itself be a join of two tables (F2), and a sort with a large inner `LIMIT` holds that many rows (F1).
- F1 and F2 multiply row counts by row width and need only ordinary cells. The table above did not include them. Other such shapes may exist: the planner chooses the plan, and other data, statistics or locales may choose another.
- Two worst-case `ILIKE` over 10 MB cells took about 1.1 to 1.5 s for three rows, and `statement_timeout` does not interrupt them.

## Card 1.3 verification results

From local runs with Node 22.24.0 on ephemeral PostgreSQL 16 clusters. They record observations and close no gate. Source paths are under `node_modules/`.

`bash scripts/check.sh` on the redesign: unit 597 of 597 and integration 86 of 86 passed, `npm audit` found 0 vulnerabilities. The unit run includes 4000 generated and 4000 edited fuzz statements (`tests/unit/sqlGuardFuzz.test.ts`). `tests/integration/sqlGuardLoad.test.ts` runs the heaviest accepted shapes and 150 accepted fuzz queries through the query tool and requires each to end within 3.5 s with cells of at most 1 MB. It also runs the grouped, sorted and cast shapes of the review on a skewed key with a large cell and requires each backend to stay under 200 MB. The author ran 82 mutations, each removing or loosening one control. 81 turned their test red. The one that did not removes the `GROUP BY` part of the `lower`/`upper` rule and runs only the fuzzer, which does not generate that shape; the unit test turns red for it. These are the author's own runs, not verified by a reviewer.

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

- PostgreSQL 17, Neon or any pooler, a real TLS connection, Node 26, and CI.
- SQL guard, read tools, manifest digest, stdio and HTTP transports, stateless handling, header parity, and legacy handshake rejection: run locally, not yet accepted.
- Memory under a deployment limit (cgroups), with many concurrent queries, or with large tables.
- Auth, token create and revoke, scopes, tenancy, rate limits, redaction, and the audit hash chain.
- Injection telemetry is not built.
- Task tools, approval and cancel CLIs, and the bounded runner.
- The 30 adversarial cases, 20 benign cases, flood test, latency threshold, and Inspector CLI end-to-end run.
- CI workflow.

External facts still TO VERIFY:

- Official OWASP MCP01 to MCP10 titles (especially MCP06 dual naming).
- libpg-query on PostgreSQL 17.
- Specification rules for `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` (Card 1.3/2.3).
- SQLSTATE `57014`: seen in Card 1.3 runs; the Card 2.2 gate is still open. `25006`, `42501`, and refused connections are recorded under [Card 1.2 verification results](#card-12-verification-results).
- Neon limits and cold start.
- Claude Code compatibility with stateless 2026-07-28.
