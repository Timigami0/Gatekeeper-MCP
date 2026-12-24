# Status

**Snapshot (end of the Week 1 day run)**

1. Task 0, Card 1.1 (`44b5d30`) and Card 1.2 (`932e191`) are accepted and pushed to `week1/foundation-core`.
2. **Card 1.3 is BLOCKED** (`reject_count` 2). Its rejected code is saved on the branch as a backup only. **Do not merge the branch as it stands.**
3. Cause: the SQL guard accepts queries that exhaust PostgreSQL memory or run far past `statement_timeout`. No review found a read outside the four analytics tables.
4. Needed: an Overlord decision on Card 1.3 (options below).
5. Card 2.1 is not started. Nothing is merged or deployed.

## Current state

- Phase: Week 1 build. The docs were merged into `main` by the Overlord via PR #1 (merge commit `bec39c2`).
- Cards: 1.1 to 4.3 in [`tasks/BACKLOG.md`](../tasks/BACKLOG.md). Cards 1.1 and 1.2 passed independent review. Card 1.3 is BLOCKED. Cards 2.1 to 4.3 are not started.
- `reject_count`: Task 0 (this status sync) 1, Card 1.1 1, Card 1.2 1, Card 1.3 2 (BLOCKED). The docs review reached 3 at Round 3 (see below). The first Round 4 review then rejected `tasks/BACKLOG.md` as well, which makes 4; the one-line fix was accepted afterwards.
- `scripts/check.sh`: exists since Card 1.1. `CLAUDE.md` section 12 still says it does not.
- Docs review: Round 3 was **REJECTED** for two files. Round 4 was accepted after a one-line fix (see below).

## Overlord decisions

These are decisions, not proposals.

- **OP3:** `gatekeeper_app_rw` gets `SELECT` only on `ops_tickets` and `api_tokens`, and `SELECT` plus `INSERT` only on `approvals` (no `UPDATE` or `DELETE`). Expiry is checked at read or consume, or via the approver role.
- **OP4:** `gatekeeper_approver` gets `SELECT`, `INSERT`, `UPDATE` on `tenant_audit_heads` (for `FOR UPDATE` chain locking) and `INSERT` only on `audit_events` (no `UPDATE`, `DELETE`, or `TRUNCATE`).
- **DB1:** analytics is shared across tenants for the MVP.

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
| 1.3 | **BLOCKED**, see [Card 1.3: BLOCKED](#card-13-blocked) |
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

## Card 1.3: BLOCKED

Two independent reviews `REJECTED` the card. Both ran attack queries against a real PostgreSQL 16 through the guard and the query tool.

| Review | Blocking findings | State |
| --- | --- | --- |
| 1 | `NOT MATERIALIZED` CTEs exhaust backend memory; row truncation blocks the event loop for seconds | both constructs fixed, confirmed by review 2 |
| 2 | R1 and R2 below, and an incorrect record in this file (corrected here) | open |

- **R1 (critical):** for `x.*`, `starColumns` in `src/policy/sqlGuard.ts` takes the matching range with the most columns. PostgreSQL takes the innermost. An outer table that reuses the name hides a heavy inner subquery, so the size limit is bypassed. A 620-character query reached about 2.1 GB in one backend and stopped (`53200`) only because the reviewer had capped process memory. The orchestrator confirmed that the guard accepts this query and refuses it without the outer table.
- **R2:** large `numeric` multiplications inside one row are not interrupted by `statement_timeout`. A 1913-character query ran 14.8 s against a 3 s limit. The 2000-character cap limits this. The orchestrator confirmed that the guard accepts a query of this shape, but did not time it.
- **Smaller:** the merged column weight of `JOIN ... USING` is missing from `SELECT *`. The reviewer found this by reading and did not measure it.
- **Root cause:** the guard permits a wide SQL subset and predicts what the planner will do with it. Each prediction error is a denial of service, and PostgreSQL has no per-backend memory limit behind it.

Options for the Overlord:

1. **Narrow the subset (recommended).** Refuse reused range names and `x.*`, bound numeric literal and parameter size and multiplication, and allow little or no subquery nesting. Then one fresh review.
2. **Patch only.** Take the innermost range, fix the `USING` weight, and bound numeric literals. Smallest change, but the prediction model stays.
3. **Add an operating-system memory limit on PostgreSQL** as a second layer to either option. A managed service may not allow it.

## Card 1.3 verification results

The code and tests cited in this section are committed as a backup of rejected work, not as accepted work.


From local runs with Node 22.24.0 on an ephemeral PostgreSQL 16 cluster. `bash scripts/check.sh`: unit 390 of 390 and integration 78 of 78 passed, `npm audit` found 0 vulnerabilities. The second review then `REJECTED` the card (see above). This section records observations; it closes no gate. Source paths are under `node_modules/`.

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

- Nested subqueries, single-use CTEs, nested `BETWEEN` and nested `IN`, each under 450 characters, ran a backend out of memory under `EXPLAIN` with a 2 GB limit per process. `statement_timeout` did not prevent it. The guard adds a bound on the expanded expression size, which finding R1 bypasses.
- `SET temp_file_limit` and `set_config` of it give `42501` as `gatekeeper_ro`; exceeding it gives `53400`. Setting it with `ALTER ROLE` needs a superuser or a granted `SET` privilege, so `db/roles.sql` may fail on a managed service such as Neon (TO VERIFY).

## Checked

- `@modelcontextprotocol/server` 2.6.0 and `zod` 4.6.7 exist on npm (checked by the orchestrator in this session).
- `libpg-query` npm latest was 18.3.0 (checked by the orchestrator in this session).
- Node 22.24.0, 24.24.0, and 26.15.0 are 2026-12-07 security releases per the nodejs.org index (checked by the orchestrator in this session).
- Document reviews: round 1 to 4 architect and security-reviewer reviews, with the results above. The Round 4 acceptance covers the one-line fix at `tasks/BACKLOG.md:127`.

- Cards 1.1 and 1.2: `bash scripts/check.sh`, run by the orchestrator, exited 0 (Card 1.2: unit 121, integration 38, `npm audit` 0 vulnerabilities). Reviewers read the code; they did not run it.
- PostgreSQL 16.16 started as an ephemeral cluster in `/tmp/gatekeeper-pg16` on port 55432 and was stopped and deleted after each run.

## Open notes for the Overlord

- `lightningcss` (MPL-2.0, development only, through vitest) is marked "REUSE (proposal)" in `docs/third-party.md` and needs confirmation. The Card 1.3 SDK packages also carry CC-BY-4.0 for their documentation.
- `src/db/pools.ts`: a transaction-ending statement that a callback does not await still lets `readOnly` return success. The client is destroyed, so no state leaks.
- `gatekeeper_ro` can change its own password and default settings with `ALTER ROLE`. Grants cannot prevent this; the read-only transaction and the SQL guard must.
- `docs/decisions.md` still says TO VERIFY for items recorded here. It is outside this run's write scope.

## NOT tested

Not built or not accepted:

- PostgreSQL 17, Neon or any pooler, a real TLS connection, Node 26, and CI.

- Stdio and HTTP transports, stateless handling, header parity, and legacy handshake rejection: run locally in the rejected Card 1.3 only.
- Auth, token create and revoke, scopes, tenancy, rate limits, redaction, and the audit hash chain.
- SQL guard, read tools, and manifest digest: rejected Card 1.3, BLOCKED. Injection telemetry is not built.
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
