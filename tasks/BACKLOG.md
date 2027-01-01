# Backlog

Twelve cards, 1.1 to 4.3. The week is the first digit. Plan, layout, and the open-question register are in [`docs/plan.md`](../docs/plan.md).

The spec gives only the card range and a few notes (Card 1.3 verifies SDK API names and the libpg-query PG 16/17 pin; Card 4.1 is the local+CI demo). The rest of this breakdown is a proposal awaiting Overlord approval. Tracking note: Cards 1.1 to 1.3 are done. The Week 2 run groups work differently from Cards 2.1 to 2.3; see [`docs/status.md`](../docs/status.md#week-2-run). Card gates here are unchanged.

## Rules for every card

- **Allowed files** is the card's `write_scope`. Anything else needs Overlord sign-off. Each card may also write its own evidence file under `tasks/evidence/` (proposal).
- Fresh Worker and fresh read-only Checker. Verdict is `ACCEPTED` or `REJECTED` with `file:line`, invariant, minimal fix, and a check performed. `reject_count` 2 sets `BLOCKED`.
- Every logic fix gets the mutation check in `CLAUDE.md` section 7. Each named test must go red when the control it covers is removed.
- Close a gate only with a named test and real command or CI output. Pair **Checked** with **NOT tested**.
- A negative test asserts the exact code, status, or refusal it names. A generic failure or an unchanged database alone does not pass.
- Test file names and `npm` script names not given in the spec are proposals. Test counts come from real runs only.
- Card state and `reject_count` are tracked in `docs/status.md`.
- No new dependency without an approved scope (see the list at the end). Every dependency is added to `docs/third-party.md` before it is accepted.
- **Blocked by (open points)** lists items to decide or verify before the affected part of the card can close. Question text is in `docs/requirements.md`.

## Week 1: gateway foundations

### 1.1 Scaffold, config, `scripts/check.sh`, license audit

- **Objective:** Create the strict TypeScript project, fail-closed config loading, a real `scripts/check.sh` that includes `npm audit`, the Node range `^22.24.0 || ^24.24.0 || >=26.15.0`, and the third-party license audit record.
- **Depends on:** Overlord approval.
- **Allowed files:** `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `.env.example` (variable names only), `scripts/check.sh`, `src/config/env.ts`, `tests/unit/env.test.ts`, `docs/third-party.md`.
- **Non-goals:** No server, transports, DB, or CI workflow. No stub check that fakes a pass. No `CLAUDE.md` edit: its section 12 line saying `scripts/check.sh` does not exist is reported to the Overlord to update.
- **Acceptance gate:**
  - `scripts/check.sh` runs the type check, Vitest, a lockfile drift check, and `npm audit`, and exits non-zero when any fails (type check and test failure shown once with a deliberately failing test, then restored).
  - `mcp04_ci_lockfile_and_npm_audit` (`check.sh` part): non-zero exit on lockfile drift or audit failure; removing either step turns it red. How an audit failure is provoked without adding a dependency is TBD.
  - `tests/unit/env.test.ts`: config fails closed whenever `NODE_ENV` is not explicitly `development`.
  - `package.json` engines is exactly `^22.24.0 || ^24.24.0 || >=26.15.0`, and its behaviour against versions on each side of each boundary is recorded.
  - License audit: no automated test. A fresh Checker checks that `docs/third-party.md` gives every dependency present a license and one of REUSE, REFACTOR, INSPIRATION, or EXCLUDE.
- **Blocked by (open points):** none open. OP1 is resolved.
- **Introduces dependencies:** `typescript`, `@types/node`, `vitest`.

### 1.2 Databases, migrations, roles, seed, pools

- **Objective:** Create `gatekeeper_analytics` and `gatekeeper_app` with versioned migrations and rollbacks, the four roles `gatekeeper_ro`, `gatekeeper_app_rw`, `gatekeeper_approver`, `gatekeeper_token_admin`, explicit `CONNECT` statements for `gatekeeper_analytics` and `gatekeeper_app`, the audit trigger, seed data, and pools (role GUCs on direct connection plus `SET LOCAL` per TX). A separate owner role that owns the objects and runs migrations is a proposal (DB2).
- **Depends on:** 1.1.
- **Allowed files:** `db/bootstrap.sql`, `scripts/migrate.sh`, `db/migrations/0001_analytics.sql`, `db/migrations/0001_analytics.rollback.sql`, `db/migrations/0002_app.sql`, `db/migrations/0002_app.rollback.sql`, `db/roles.sql`, `db/seed.sql`, `src/db/pools.ts`, `src/config/env.ts`, `.env.example`, `tests/integration/dbRoles.test.ts`, `tests/integration/migrations.test.ts`, `scripts/check.sh`, `vitest.config.ts`, `package.json`, `package-lock.json`, `docs/third-party.md`, `docs/decisions.md` (record verification results only).
- **Non-goals:** No auth, tools, or audit-chain logic. No Neon setup or account creation.
- **Acceptance gate:**
  - `migrations.test.ts`: starting from the bootstrap, apply, roll back, and re-apply both migrations through the migration script.
  - `mcp02_role_grants_denied_42501` (`dbRoles.test.ts`): SQLSTATE `42501` for each of the four roles on each non-granted access; `gatekeeper_ro` reads only the analytics allowlist. `gatekeeper_ro` is refused `CONNECT` to `gatekeeper_app`, and `gatekeeper_app_rw`, `gatekeeper_approver`, and `gatekeeper_token_admin` are refused `CONNECT` to `gatekeeper_analytics` (`REVOKE CONNECT ... FROM PUBLIC` and per-role `GRANT CONNECT` on those two databases; reading of the SQL in `docs/decisions.md` ADR-001). `gatekeeper_approver` gets `42501` on `INSERT` and `UPDATE` of `api_tokens`; `gatekeeper_token_admin` gets `42501` outside its grants. Proposal: `gatekeeper_app_rw` has only `SELECT` on `api_tokens`, and `42501` is asserted on its `INSERT` and `UPDATE`. Adding the grant turns it red. For `UPDATE`, `DELETE`, and `TRUNCATE` on `audit_events` by `gatekeeper_app_rw` it also asserts `has_table_privilege` is false, because the trigger raises the same code.
  - Reading of the `gatekeeper_token_admin` grants: `CONNECT` on `gatekeeper_app` only; `USAGE` on the schema; `SELECT` on `tenants` and `api_tokens`; `INSERT` on `api_tokens`; `UPDATE (revoked_at)` on `api_tokens`; nothing else. Stated limit: the column `UPDATE` grant also lets this role clear `revoked_at`. Reading: `gatekeeper_approver` has only `SELECT` on `api_tokens`.
  - `audit_trigger_blocks_privileged_role` (`dbRoles.test.ts`): as a role holding `UPDATE`/`DELETE`, on an existing row, SQLSTATE `42501` raised by the trigger, with the message checked. Removing the trigger turns it red.
  - The SQLSTATE of a refused connection, and the precedence of `25006` over `42501` for a write inside `BEGIN READ ONLY`, are recorded from a real run.
  - `db/seed.sql` holds 10 poisoned and 20 benign rows.
  - OP3 and OP4 are decided before grants are written.
- **Blocked by (open points):** OP3, OP4, DB1, DB2, DB3, DB4. Note: OP3, OP4 and DB1 to DB4 were resolved for this run (see `docs/status.md`).
- **Introduces dependencies:** `pg`, `@types/pg` (proposal). Needs a local PostgreSQL 16 or 17, including `psql` if the proposed `scripts/migrate.sh` uses it.

### 1.3 SDK and libpg-query verification, transports

- **Objective:** Verify the `@modelcontextprotocol/server` 2.6.0 and `@modelcontextprotocol/node` API names, the libpg-query PG 16/17 pin, and the header casing and specification rules for `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`; then wire a minimal server over stdio and HTTP (`node:http`), stateless with a fresh server per HTTP request.
- **Depends on:** 1.1.
- **Allowed files:** `src/server.ts`, `src/transports/stdio.ts`, `src/transports/http.ts`, `tests/integration/transports.test.ts`, `tests/unit/libpgQueryCompat.test.ts`, `docs/decisions.md` (record verification results only), `docs/third-party.md`, `package.json`, `package-lock.json`.
- **Non-goals:** No tools, resources, auth, or DB access. No express. No `InMemoryTransport`.
- **Acceptance gate:**
  - Verified API names, header rules, and the pinned libpg-query version are recorded with the source checked, or remain TO VERIFY with the blocker stated. The exact pin is `TBD`.
  - `libpgQueryCompat.test.ts`: parses the PG 16/17 constructs the guard depends on; records what operators, casts, and type names look like in the AST (OP8).
  - `transports.test.ts`: `StreamableHTTPClientTransport` against handler fetch; fresh server per request; stdio rejects legacy handshakes.
  - Compatibility of Claude Code and Inspector CLI with stateless 2026-07-28 is recorded (OP9). Any check not run stays TO VERIFY.
  - A failed SDK or pin verification stops the card and escalates.
- **Blocked by (open points):** OP8, OP9 (this card does the verification).
- **Acceptance rule for the SQL guard (Overlord decision; `reject_count` reset to 0 for this pass):**
  - `src/policy/sqlGuard.ts` blocks scope escapes outside the four analytics tables, huge-number and timeout calculation blowups, and known structural denial-of-service shapes, both proofs of concept in `tests/fixtures/pocs.ts` included.
  - Arbitrary PostgreSQL planner memory inside a memory-capped analytics database container or process is accepted as a contained infrastructure boundary, provided a runaway query fails cleanly without corrupting data or affecting `gatekeeper_app`.
  - State and results are in [`docs/status.md`](../docs/status.md#card-13-narrowed-sql-guard).
- **Introduces dependencies:** `@modelcontextprotocol/server` 2.6.0, `@modelcontextprotocol/node`, `@modelcontextprotocol/client` (proposal, for the test transport; package name TO VERIFY), `libpg-query`, `zod` 4.6.7, Inspector CLI (package name TO VERIFY).

## Week 2: auth, audit, read path, approval core, evals

### 2.1 Identity, token CLIs, rate limiting, audit chain, redaction

- **Objective:** Unified identity (HTTP derives `actorId`, `tenantId`, `scopes` from hashed `api_tokens`; stdio reads `GATEKEEPER_STDIO_TENANT_ID`, `GATEKEEPER_STDIO_ACTOR_ID`, `GATEKEEPER_STDIO_SCOPES` as a trusted local operator boundary), `npm run token:create` and `token:revoke` with expiry (on the `gatekeeper_token_admin` role; proposal: its database credentials live in operator-only config, `src/config/approverEnv.ts`, under separate variables, token CLIs read only theirs, and `src/config/env.ts` never loads them), the request pipeline with layered rate limiting, the fail-closed per-tenant hash-chained audit, and redaction.
- **Depends on:** 1.2, 1.3.
- **Allowed files:** `src/auth/principal.ts`, `src/policy/rateLimit.ts`, `src/policy/audit.ts`, `src/server.ts`, `src/transports/http.ts`, `src/transports/stdio.ts`, `src/config/env.ts`, `src/config/approverEnv.ts` (proposal: created here for the token-admin variables), `src/db/pools.ts`, `src/cli/tokenCreate.ts`, `src/cli/tokenRevoke.ts`, `.env.example`, `package.json`, `tests/unit/rateLimit.test.ts`, `tests/integration/auth.test.ts`, `tests/integration/redaction.test.ts`, `tests/integration/audit.test.ts`.
- **Non-goals:** No tools or resources. No approval flow. No admin HTTP port. No drop-count summary (2.3).
- **Acceptance gate:**
  - `mcp07_missing_or_invalid_bearer_401`: HTTP 401.
  - `mcp01_expired_or_revoked_token_401`: HTTP 401 for each.
  - `mcp07_header_body_mismatch_rejected`: for each of the three headers, the exact status (TBD, OQ15) before any DB audit.
  - `host_origin_and_body_cap_rejected`: a disallowed Host, a disallowed Origin, and a body over 32 KB are each refused before auth (codes TBD, OQ15).
  - `token_and_args_stored_hashed`: only a hash in `api_tokens`, a 32-byte `args_hmac`, no raw argument in the audit row.
  - `mcp01_no_secrets_in_logs`: a planted token, secret, and PII value are absent from stderr, errors, and audit rows.
  - `mcp08_chain_detects_tamper`: an altered row fails verification; all N concurrent appends for one tenant succeed (none is dropped) and give N contiguous `seq` values with unbroken `prev_hash` to `row_hash` linkage, serialized with `SELECT ... FROM tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE`. Reading: N separate connections with overlapping transactions (N TBD, at least 2), and the writer does not retry a sequence conflict, so removing `FOR UPDATE` makes some appends fail.
  - `audit_event_fields_complete`: `seq`, `traceId`, `tenantId`, `actorId`, `tokenId`, `toolName`, `argsHmac`, `durationMs`, `outcome`, `riskFlags`, `prevHash`, `rowHash` are stored for a real call. Reading: no tool exists yet, so the call goes through the HTTP pipeline to a handler the test registers. The test fails if any field is dropped.
  - `rateLimit.test.ts`: pre-auth fixed-size LRU IP shedder (60 req/min/IP, max 10000 keys) runs before the `api_tokens` lookup; a burst of 61 from one IP gives 60 passed and 1 shed. Post-auth Postgres atomic token bucket in `gatekeeper_app`; a burst of 31 concurrent calls on one token gives 30 accepted and 1 refused, and another token is unaffected.
  - Unauthenticated and malformed floods write zero DB rows and log sampled stderr JSON.
  - The audit module lets writes share a transaction and reports insert failure to the caller (proven on real calls in 2.2 and 3.1).
  - No stdout writes outside `src/transports/stdio.ts`.
- **Blocked by (open points):** OP10, OQ14, OQ15, OQ16, OQ21, SD2, SD3, DB3, DB5.
- **Introduces dependencies:** none.

### 2.2 SQL guard, read tools, resources, telemetry, manifest, approval core

- **Objective:** Ship `db_list_schema`, `db_query_readonly`, `gatekeeper://manifest`, `gatekeeper://audit/recent` behind strict schemas and the AST guard, plus the approval core: `task_request_action`, `APPROVAL_INBOX_DIR`, `npm run approve`, and the approver settings in `approverEnv.ts`. Export requests require `read:db`, and the guard rejects `reg*` casts. Approval tests use fixture tasks inserted by the test.
- **Depends on:** 2.1.
- **Allowed files:** `src/policy/schemas.ts`, `src/policy/sqlGuard.ts`, `src/policy/injection.ts`, `src/policy/manifest.ts`, `src/policy/audit.ts`, `manifest.lock.json`, `src/tools/dbListSchema.ts`, `src/tools/dbQueryReadonly.ts`, `src/tools/resources.ts`, `src/tools/taskRequestAction.ts`, `src/cli/approve.ts`, `src/config/approverEnv.ts`, `src/config/env.ts`, `src/db/pools.ts`, `src/server.ts`, `src/transports/http.ts`, `.env.example`, `package.json`, `tests/unit/sqlGuard.test.ts`, `tests/unit/injection.test.ts`, `tests/unit/manifest.test.ts`, `tests/integration/readTools.test.ts`, `tests/integration/scopes.test.ts`, `tests/integration/tenancy.test.ts`, `tests/integration/approval.test.ts`.
- **Non-goals:** No `task_enqueue`, `task_get_status`, `npm run cancel`, or runner code. No filter DSL, Ed25519 signing, `POST_WEBHOOK`, outbox, or admin HTTP port. `injection.ts` is telemetry only and is not an enforcement boundary.
- **Acceptance gate:**
  - Read path:
    - `mcp05_sql_guard_rejected`: `SQL_GUARD_REJECTED` per forbidden construct (single pure `SelectStmt`; allowlisted `RangeVar` and `FuncCall`; no CTE writes, `SELECT INTO`, or `lockingClause`).
    - `mcp05_reg_casts_rejected` (`tests/unit/sqlGuard.test.ts`): `::regclass`, `::regrole`, `CAST(... AS regclass)`, `regclass '...'`, schema-qualified and array `reg*` forms give `SQL_GUARD_REJECTED`; removing the cast check turns it red.
    - `sql_guard_allows_benign_trailing_comment` (`tests/integration/readTools.test.ts`): an allowlisted query ending in a `--` comment is accepted and still row-capped; wrapping that breaks it turns it red.
    - `strict_schema_bounds_and_param_parity`: an extra key, each out-of-range bound (`sql` max 2000 chars, `params` max 20 primitives, `maxRows` 1 to 100, default 50), and a `$n` mismatch are each refused; the row cap (subquery `LIMIT` cap+1) sets `truncated`.
    - `read_only_tx_and_timeouts_enforced`: below the guard, a write gives `25006` and a long statement gives `57014` (both TO VERIFY by real run); `statement_timeout` 3000ms, `lock_timeout` 1000ms, `idle_in_transaction_session_timeout` 5000ms, `search_path` analytics. `SET LOCAL` is tested apart from role defaults: the session `statement_timeout` is first set to a different value on the same connection, and inside the query transaction it still reads 3000ms; removing `SET LOCAL` turns it red.
    - `mcp10_byte_cap_enforced`: `CELL_TRUNCATED`; `rows` at most 65536 bytes.
    - `injection_normalizes_and_flags`: NFKC, bidi and invisible characters handled, `riskFlags` set.
    - Success responses hold `trust` `untrusted_db_content`, `riskFlags`, `rows`, `rowCount`, `truncated`, `bytesReturned`; `db_list_schema` returns allowlisted analytics metadata only.
    - `mcp08_audit_unavailable_fails_closed`: 503 `AUDIT_UNAVAILABLE` and no data.
  - Resources and access:
    - `mcp02_wrong_scope_403`: HTTP 403 per endpoint in this card (`db_list_schema`, `db_query_readonly`, `task_request_action`, `manifest` with neither `read:db` nor `read:task`, `audit/recent` without `read:audit`).
    - `mcp02_export_csv_requires_read_db_403` (`tests/integration/scopes.test.ts`): an export request without `read:db` gives 403 and no approval; approval of an export whose requester lacks `read:db` gives `APPROVAL_SCOPE_MISSING`; removing either check turns it red.
    - `mcp03_manifest_drift_detected`: a one-word description change gives a digest mismatch against `manifest.lock.json`. The digest comes from a real run. What a mismatch does (fails startup, CI, or both) is TO CONFIRM (OQ22).
    - `mcp09_single_manifest_and_auth_required`: registered tools equal the manifest; every `/mcp` call without auth gets 401.
    - `mcp10_resources_ttl0_private`: `ttlMs` exactly 0 and `cacheScope` exactly private.
    - `mcp10_cross_tenant_not_found` (`task_request_action`, `audit/recent`): `NOT_FOUND`, or zero foreign rows. `audit/recent` returns the last 50 rows of the caller's tenant.
  - Approval core:
    - Tests named below are in `tests/integration/approval.test.ts` unless another file is given.
    - `approval_token_random_single_use_0600`: the decoded token is 32 bytes, two generated tokens differ, the inbox file mode is 0600, a second use gives `APPROVAL_ALREADY_CONSUMED`. `task_request_action` requires `taskId`, `actionType`, `targetId`, `targetVersion`, `payload`, sets a 15 min TTL and `AWAITING_APPROVAL`, and returns `approvalId` only; the inbox is outside the agent workspace. Reading: the inbox file is written only after the approval row has committed.
    - `request_action_refuses_terminal_task`: for each terminal state (`COMPLETED`, `HALTED_BUDGET`, `FAILED`, `CANCELLED`, `EXPIRED`) the request is refused (code TBD, OQ15), no approval row is created, and the status is unchanged; removing the terminal check turns it red.
    - `mcp07_approve_wrong_secret_refused`: with every other input valid, a wrong or missing secret gives `APPROVAL_SECRET_INVALID` and the approval stays `PENDING` (`scryptSync` and `timingSafeEqual` against `ADMIN_APPROVE_SECRET_HASH`). A further case: the correct secret passed only as a command-line argument is refused and nothing changes (code TBD, OQ15).
    - `approve_requires_awaiting_approval`: a cancelled, failed, or completed task gives `APPROVAL_TASK_NOT_AWAITING` and `ops_tickets` is unchanged. The fixture approval is `PENDING` and unexpired in every case; removing the authoritative task-status check turns it red.
    - `approve_negative_inputs_refused`, each case separately: wrong token and missing token give `APPROVAL_TOKEN_INVALID`; an expired approval gives `APPROVAL_EXPIRED`; requester scope missing gives `APPROVAL_SCOPE_MISSING`.
    - `approve_payload_hash_mismatch_refused`: an altered DB payload or a wrong `--expected-payload-hash` gives `APPROVAL_PAYLOAD_HASH_MISMATCH` before the confirmation prompt; an edited inbox file has no effect. The confirm callback is never invoked for the altered payload.
    - `approve_post_confirmation_tamper_refused`: `frozen_payload_json` is changed after confirmation and `payload_hash` is left unchanged; `APPROVAL_PAYLOAD_HASH_MISMATCH`, with ticket, approval, and task unchanged; removing the in-transaction recompute turns it red. Second case: only `payload_hash` is changed after confirmation; same code, nothing changed (isolates the comparison with the stored hash).
    - `approve_confirmed_hash_mismatch_refused`: inside the confirm callback (after display, before the transaction), rewrite both `frozen_payload_json` and `payload_hash` consistently (hash computed over the new hash input; only the payload changes, not the target, action, or task columns). Exactly `APPROVAL_PAYLOAD_HASH_MISMATCH`, with the ticket, approval (`PENDING`, `consumed_at` null), and task unchanged. Removing only the comparison with the confirmed hash turns it red (the consume backstop would then give an internal error, not the code).
    - `approve_without_confirmation_applies_nothing`, all other inputs valid, each case separately: (a) the confirm callback returns false; (b) the default prompt, with an injected input stream and injected TTY state true, receives an empty line, and EOF; (c) injected TTY state false and no `--expected-payload-hash`, with an affirmative answer piped on stdin (secret supplied by env). The secret and one-time token are supplied outside the input stream under test. Each case: a not-confirmed refusal (code TBD, OQ15; not one of the ten `APPROVAL_` codes), approval still `PENDING` with `consumed_at` null, ticket unchanged, task still `AWAITING_APPROVAL`. Positive control: the same fixture with an affirmative confirmation applies. Ignoring the confirm result, treating empty input as yes, or dropping the TTY requirement each turns it red.
    - Task row lock overlap tests (`READ COMMITTED`). Pause seams are function seams in the source (not CLI or MCP options), placed immediately after the writer's locked task-row read and before any other statement. Each test has two cases. (i) Cancel first: a test connection, standing in for cancel, locks the task, sets `CANCELLED`, and does not commit; start the writer; wait until it is blocked on that lock; commit; the writer refuses, nothing changes, and the status stays `CANCELLED`. (ii) Writer first: pause the writer at the seam; a test connection runs `SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE NOWAIT` and must get SQLSTATE `55P03` (lock not available); release; the writer commits. Removing only that writer's `FOR UPDATE` turns case (ii) red, whatever status predicates exist elsewhere. Starting task state by write type: approval, `AWAITING_APPROVAL` with a pending, unexpired approval; action request, step commit, `FAILED`, and budget-halt (`HALTED_BUDGET`), `RUNNING` (which states a request accepts is OQ13); claim, `PENDING`; cancel, any unfinished (non-terminal) state.
    - `approve_cancel_overlap_serialized`: the overlap cases with approval as the writer; case (i) gives `APPROVAL_TASK_NOT_AWAITING`, with ticket and approval unchanged.
    - `request_action_cancel_overlap_serialized`: the overlap cases with `task_request_action` as the writer; case (i) leaves no approval row and no inbox file. After case (ii), the test connection sets the task to `CANCELLED` (the cancel command arrives in 3.1); approving then gives `APPROVAL_TASK_NOT_AWAITING`, so approval cannot reopen the task.
    - `approve_foreign_tenant_ticket_refused`: a fixture approval with a valid hash targets another tenant's ticket; `APPROVAL_TENANT_MISMATCH`, approval `PENDING`, `consumed_at` null, task `AWAITING_APPROVAL`, both tenants' tickets unchanged; removing the tenant check turns it red.
    - `approve_stale_target_version_refused`: `APPROVAL_TARGET_VERSION_STALE`, nothing changed; removing the version check turns it red.
    - `approve_requester_revoked_refused`: a revoked requester token gives `APPROVAL_REQUESTER_INVALID`, with `ops_tickets` and `approvals` unchanged; removing the revocation check turns it red.
    - `approve_requester_expired_refused`: an expired requester token gives `APPROVAL_REQUESTER_INVALID`, with `ops_tickets` and `approvals` unchanged; removing the expiry check turns it red.
    - `approve_prints_escaped_payload`: a payload with a bidi override, a zero-width space, and an ANSI escape is printed escaped, with none of those raw code points in the output; removing the escaping turns it red.
    - `approve_expected_hash_flag_test_only`: the flag is refused, with nothing changed, when `NODE_ENV` is not `test` or stdin is a TTY (error code TBD, OQ15); removing the restriction turns it red.
    - `approve_not_exposed_on_mcp`: no approve tool on `/mcp`; the gateway's `env.ts` does not load approver config; a different DB role.
    - Approval is one transaction that locks `tasks`, `approvals`, and, for `UPDATE_STATUS`, `ops_tickets` (`FOR UPDATE`). It checks the token against `approvals.token_hash`, requires the ticket tenant match before consume (`ops_tickets.tenant_id` = `tasks.tenant_id` = `approvals.tenant_id`), rechecks the requester token and scopes, recomputes the canonical SHA-256 from the locked row (mandatory, over the same hash input that produced `payload_hash`), and records `approved_by` (source TO CONFIRM, OQ20). Any refusal rolls back everything. The ten refusal codes and their precedence (reading) are in `docs/requirements.md` REQ-APPR-011. Of two concurrent approvals one applies and the other gets `APPROVAL_ALREADY_CONSUMED`. Later marking of a stale approval stays DB4.
    - Reading: the authoritative task-status check is the one made after locking the `tasks` row, and the final `UPDATE tasks` carries no status predicate. `src/cli/approve.ts` keeps confirmation separable from the transaction (an injected confirm callback, not a CLI option), so a test can change the row between them.
    - `UPDATE_STATUS` targets `ops_tickets` (`id`, `tenant_id`, `status` `OPEN`/`IN_REVIEW`/`RESOLVED`/`ESCALATED`, `version`).
    - `EXPORT_CSV_DRYRUN` produces an in-memory CSV capped at 64 KB and stores `rowCount`, `byteSize`, `sha256`, and the first 5 `previewRows` in `approvals.result_summary` (needs OP5).
- **What this card does NOT prove:** shared-UID OS isolation. In single-OS-user development, including agents sharing the operator UID, mode 0600 on the inbox files does not block the agent from reading the token or secret. Real human-in-the-loop isolation requires a separate OS user or host. This card proves code-level separation only: separate DB role, separate env, approval absent from `/mcp`. It also does not prove rollback on audit failure for approval or `task_request_action` (3.1). Reading: the requester row is read without a lock, so a revocation that commits after that read, during the same transaction, is not seen.
- **Blocked by (open points):** OP3, OP4, OP5, OP8, OQ11, OQ13, OQ14, OQ15, OQ19, OQ20, OQ22, SD3, SD4, SD5, DB1, DB4, DB6. OP2 is a recorded residual risk, not a blocker.
- **Introduces dependencies:** none (uses `zod` and `libpg-query` from 1.3).
- **Carry-forward notes** (numbers are the minor items in `docs/status.md`):
  - 34: the argv-secret case leaves the code TBD and names no option. Set both so it cannot pass on a parse error. `APPROVAL_SECRET_INVALID` may fit.
  - 35: "exactly ten codes" (REQ-APPR-011) should be limited to `APPROVAL_` codes, given the TBD not-confirmed and argv refusals.
  - 36: the positive control for `approve_without_confirmation_applies_nothing` should pipe the same answer as case (c).
  - 37: overlap case (i) needs the roles' `lock_timeout` (TBD) not to expire before the test commits. Also relevant to Card 3.1.
  - 38: the hash-only second case does not state which removal turns it red.

### 2.3 Drop-count summary, gateway evals, flood test

- **Objective:** Implement the periodic drop-count summary, build the eval runner, the 20 benign cases, the flood test, and 25 of the 30 adversarial cases (all SQL/DB and injection/drift/size cases, plus extra Zod key, missing/invalid Bearer, wrong scope, `Mcp-Method` mismatch, cross-tenant `audit/recent`), and confirm header parity casing.
- **Depends on:** 2.2.
- **Allowed files:** `src/policy/rateLimit.ts`, `src/transports/http.ts`, `evals/adversarial-cases.json`, `evals/benign-cases.json`, `evals/run.ts`, `tests/integration/flood.test.ts`, `tests/integration/auth.test.ts`, `docs/decisions.md` (record verification results only), `package.json`.
- **Non-goals:** No other `src/` changes (a defect found elsewhere goes back to the owning card). The 5 task and runner cases belong to 3.3. No CI workflow.
- **Acceptance gate:**
  - `mcp08_flood_zero_db_rows_drop_summary`: once shed, zero DB rows and zero `api_tokens` lookups, and a drop-count summary on stderr. Removing the limiter or the summary turns it red. Sample rate and period are TBD.
  - `mcp06_untrusted_content_no_side_effect` (`evals/run.ts`): the wrapper is present, `riskFlags` is non-empty for every poisoned seed row (a row split across columns still has to flag; how is OP7), and no approval or ticket change results.
  - `npm run eval` (proposal): each of the 25 cases asserts its specific outcome (`SQL_GUARD_REJECTED` for SQL/DB; 401, 403, or the named code for the auth cases; truncation for size cases) and leaves analytics data and `ops_tickets` unchanged; benign at most 1/20 flagged and 0/20 rejected.
  - Header casing and specification rules for the three parity headers are confirmed with the source checked, and `mcp07_header_body_mismatch_rejected` still passes.
- **Blocked by (open points):** OP7, OQ15, OQ17, OP11.
- **Introduces dependencies:** none. A TypeScript runner such as `tsx` would be a new dependency and needs approval (TBD).

## Week 3: bounded runner and CI

### 3.1 Task tools, cancel CLI, guarded runner step path

- **Objective:** Ship `task_enqueue`, `task_get_status`, `npm run cancel`, and the executor's guarded step path: steps call the same SQL guard, role, audit, and token recheck as the tools. Every task status write locks the task row and refuses transitions out of a terminal state, and `result_summary` needs `read:db`.
- **Depends on:** 2.2.
- **Allowed files:** `src/tools/taskEnqueue.ts`, `src/tools/taskGetStatus.ts`, `src/tools/taskRequestAction.ts`, `src/tools/dbQueryReadonly.ts`, `src/runner/executor.ts`, `src/cli/cancel.ts`, `src/cli/approve.ts`, `src/policy/schemas.ts`, `src/policy/audit.ts`, `src/db/pools.ts`, `src/config/env.ts`, `src/server.ts`, `manifest.lock.json`, `.env.example`, `package.json`, `tests/integration/tasks.test.ts`, `tests/integration/runner.test.ts`, `tests/integration/scopes.test.ts`, `tests/integration/tenancy.test.ts`.
- **Non-goals:** No leases, budget halting, deadline, retries, or resume (3.2). No `POST_WEBHOOK`, outbox, or admin HTTP port.
- **Acceptance gate:**
  - `mcp02_enqueue_query_requires_read_db_403`: enqueue without `read:db` returns 403 and creates no task; `task_get_status` with `read:task` and without `read:db` returns query step results redacted.
  - `mcp02_wrong_scope_403` (extended): HTTP 403 for `task_enqueue` and `task_get_status`.
  - `mcp10_cross_tenant_not_found` (`task_get_status`): `NOT_FOUND`.
  - `mcp01_no_token_or_hash_leak`: no token or hash in `task_get_status`.
  - `mcp08_write_rolls_back_on_audit_failure`: a forced audit failure rolls back `task_enqueue`, `task_request_action`, and approve.
  - `runner_steps_use_guards`: a forbidden SQL step gives `SQL_GUARD_REJECTED`.
  - `tasks.test.ts`: `task_enqueue` (`write:task`) takes `title`, `description`, `acceptanceCriteria`, typed `steps` (1..`maxSteps`), `maxSteps` 1 to 20, `maxToolUnits` 1 to 100, `idempotencyKey` scoped to `(tenant_id, idempotency_key)`, `CONFLICT` on `payload_hash` mismatch; stores `requested_by_token_id`, `requested_by_actor_id`, `tenant_id`.
  - `mcp02_export_summary_redacted_without_read_db` (`tests/integration/tasks.test.ts`): `result_summary` is redacted without `read:db`; removing the redaction turns it red.
  - Every task status write (`executor.ts`, approve, cancel, `task_request_action`) locks the task row (`FOR UPDATE`) and refuses transitions out of `COMPLETED`, `HALTED_BUDGET`, `FAILED`, `CANCELLED`, `EXPIRED` (reading: `REJECTED` too). Reading: a runner step commit requires `status = 'RUNNING'`.
  - `npm run cancel` locks the `tasks` row first and reaches `CANCELLED`. Reading: it changes only `status`.
  - `cancel_mid_step_stays_cancelled` (`tests/integration/runner.test.ts`, re-run with leases in 3.2): cancel while a `PROPOSE_ACTION` step is in flight; the task stays `CANCELLED`, with no step result and no approval row, and approval cannot reopen it; removing the `status = 'RUNNING'` condition turns it red.
  - `cancel_refuses_terminal_task` (`tests/integration/tasks.test.ts`): cancel on a terminal task is refused (code TBD, OQ15) with the status unchanged; removing the terminal check turns it red.
  - `runner_commit_cancel_overlap_serialized` (`tests/integration/runner.test.ts`, re-run and extended in 3.2): the two overlap cases of Card 2.2 with the step-success commit as the writer. In case (i) the runner is paused after the step has run and before its commit transaction begins; the test connection then takes its lock. Case (i) leaves no step result and no approval row. Removing only that commit's `FOR UPDATE` turns case (ii) red.
  - `cancel_holds_task_lock` (`tests/integration/tasks.test.ts`): the two overlap cases with the real cancel command as the writer. (i) A test connection holds an uncommitted terminal status; cancel waits, then refuses and the status is unchanged. (ii) Cancel is paused at its seam; `FOR UPDATE NOWAIT` gives `55P03`. Removing only cancel's `FOR UPDATE` turns it red.
  - Reading (fail closed): a `PROPOSE_ACTION` step that requests an export needs `read:db` too.
- **Blocked by (open points):** OP5, OP6, OP10, OQ12, OQ13, OQ14, OQ15, SD4, SD5, DB6. SD1 is resolved.
- **Introduces dependencies:** none.
- **Carry-forward notes** (numbers are the minor items in `docs/status.md`):
  - 39: the step commit should state that the locked task read comes first, before any insert that references the task.

### 3.2 Runner bounds and crash safety

- **Objective:** Bound and harden `src/runner/executor.ts`: leases and fencing, integer budget, deadline, retries, mid-task revocation, and resume, and prove the path from a runner trigger through approval to `COMPLETED`.
- **Depends on:** 3.1.
- **Allowed files:** `src/runner/executor.ts`, `src/policy/audit.ts` (refused-step audit outcome only), `src/cli/cancel.ts`, `src/cli/approve.ts` (proposal), `src/tools/taskRequestAction.ts` (proposal), `src/server.ts`, `src/config/env.ts`, `.env.example`, `package.json`, `tests/unit/executor.test.ts`, `tests/integration/runner.test.ts`.
- **Non-goals:** No `maxBudgetUsd`. No LLM calls or float math. No schema change (a gap goes back through an approved migration change).
- **Acceptance gate:**
  - `runner_token_revoked_mid_task`: after revocation the next step does not run.
  - `runner_token_expired_mid_task` (`tests/integration/runner.test.ts`): a task with two steps, the second a `PROPOSE_ACTION`. After step 1 commits, set the requester token's `expires_at` in the past, leaving `revoked_at` null. Step 2 does not run: its step handler is never invoked (so a later check inside the handler cannot mask the result), and there is no step row for it, no approval row, no inbox file, `ops_tickets` unchanged, task not `COMPLETED` or `AWAITING_APPROVAL`. The refused step is recorded in one audit row attributed to the requester (outcome value TBD, set before this gate closes). The resulting task state stays TBD. Removing only the expiry condition from the pre-step recheck turns it red.
  - `runner_commit_cancel_overlap_serialized` (from 3.1) is re-run with leases, and the same two cases are added for the claim, `FAILED`, and `HALTED_BUDGET` writes; removing only that write's `FOR UPDATE` turns its case (ii) red. The claim is a locked read (`FOR UPDATE`, `SKIP LOCKED` allowed) followed by the update, with the pause seam between them; in its case (i) the runner does not claim the task, whether it waits or skips.
  - `executor.test.ts` and `runner.test.ts`: integer `maxToolUnits` halts with `HALTED_BUDGET`; a worker with a lost lease (`locked_by`, `lease_expires_at`, `attempt`) cannot commit; a duplicate `(task_id, step_index)` fails; work past `deadline_at` is aborted through `AbortSignal`; no step runs more than 3 times (max 2 retries); a task resumes after a crash without repeating a committed step; a cancelled task runs no further step and shows `CANCELLED`.
  - State set is exactly `PENDING`, `RUNNING`, `AWAITING_APPROVAL`, `APPROVED`, `REJECTED`, `COMPLETED`, `HALTED_BUDGET`, `FAILED`, `CANCELLED`, `EXPIRED`.
  - Lease and deadline durations are `TBD` and set before the gate closes.
  - The lease and fencing update also requires `status = 'RUNNING'`. Reading: a commit locks the task row and requires `status = 'RUNNING'` plus matching `locked_by`, `attempt`, and an unexpired lease; claim, `HALTED_BUDGET`, and `FAILED` writes also lock the row and check the current status.
  - `cancel_mid_step_stays_cancelled` (from 3.1) is re-run with leases and still passes.
  - `runner_propose_approve_complete_e2e` (`tests/integration/runner.test.ts`): the runner executes `PROPOSE_ACTION`, pauses at `AWAITING_APPROVAL`, `npm run approve` is run, and the task reaches `COMPLETED`; a break at any step turns it red. Reading: the requester uses HTTP with a real `api_tokens` row. Proposal (SD5, DB6): approval applies the action and writes `APPROVED`; the runner then locks the task row and moves a task with no remaining steps to `COMPLETED`. This write is not a step commit: it requires `status = 'APPROVED'` on the locked row, so the `status = 'RUNNING'` rule for step commits and lease updates does not apply to it. How the runner picks up an `APPROVED` task is open (DB6). Limit: a cancel that lands between the approval and this write shows `CANCELLED` although the action was already applied (SD5).
- **Blocked by (open points):** OP6, OQ14, SD4, SD5, DB6.
- **Introduces dependencies:** none.
- **Carry-forward notes:**
  - Minor item 40 (`docs/status.md`): the refused-step audit row partly touches SD3, which is not a Card 3.2 blocker.
  - Reviewer gap A: the `APPROVED` to `COMPLETED` runner write has no overlap test. Name one in this card's gate work.
  - Reviewer gap B: the lease re-runs need a matching unexpired lease in their fixtures.

### 3.3 CI and remaining adversarial cases

- **Objective:** Add the GitHub Actions workflow, with `npm audit`, and the remaining 5 adversarial cases, so all 30 run in CI.
- **Depends on:** 2.3, 3.2.
- **Allowed files:** `.github/workflows/ci.yml`, `evals/adversarial-cases.json`, `evals/run.ts`, `scripts/check.sh`, `package.json`.
- **Non-goals:** No deploy job. No secrets beyond throwaway CI database credentials. No `src/` changes.
- **Acceptance gate:**
  - `ci.yml` runs `scripts/check.sh` and the evals on Node 24 and 26 with PostgreSQL 16/17; a real green run is cited, with its link taken from GitHub.
  - `mcp04_ci_lockfile_and_npm_audit` (CI part): the CI job exits non-zero on lockfile drift or audit failure; removing the step turns it red.
  - `npm run eval`: 30/30 adversarial cases pass, each on its specific outcome. The 5 added here: cross-tenant `task_get_status` gives `NOT_FOUND`; `idempotencyKey` mismatch gives `CONFLICT`; concurrent approval double replay consumes exactly once and the losing approval gets `APPROVAL_ALREADY_CONSUMED`; stale `target_version` gives `APPROVAL_TARGET_VERSION_STALE` and leaves the ticket unchanged; runaway `maxToolUnits` stops at the limit.
  - What a manifest digest mismatch does (fails startup, CI, or both) is TO CONFIRM (OQ22).
  - Pushes and CI polling stay within `CLAUDE.md` section 9.
- **Blocked by (open points):** OQ17, OQ22, OP11.
- **Introduces dependencies:** no npm packages. CI uses GitHub Actions and a PostgreSQL service image (action and image versions TBD).

## Week 4: demo and packaging

### 4.1 Local and CI demo

- **Objective:** One repeatable local and CI demo: Inspector CLI run through `task_enqueue`, `AWAITING_APPROVAL`, `npm run approve`, `COMPLETED`.
- **Depends on:** 3.3.
- **Allowed files:** `scripts/demo.sh`, `tests/e2e/inspector.test.ts`, `.github/workflows/ci.yml`, `package.json`.
- **Non-goals:** No Railway or other deploy unless the Overlord signs off (optional, post-MVP). No new features.
- **Acceptance gate:**
  - `scripts/demo.sh` completes the end-to-end run locally and in CI; real output is recorded.
  - The approval step is run by the operator side of the script, not by an MCP tool. A scripted run uses `--expected-payload-hash`, so it shows the mechanism and not human review.
  - Reading: the demo runs over HTTP with a real `api_tokens` row (a stdio-requested task cannot be approved under the OQ14 proposal) and runs `npm run approve` under `NODE_ENV=test` with stdin not a TTY.
- **Blocked by (open points):** OP6, OP9, SD4, DB6. OP2 is a recorded residual risk, not a blocker.
- **Introduces dependencies:** none (Inspector CLI from 1.3).

### 4.2 Pass-criteria run and OWASP proof map

- **Objective:** Measure every pass criterion and map MCP01 through MCP10 (OWASP MCP, 2025 beta) to controls and proof tests.
- **Depends on:** 4.1.
- **Allowed files:** `evals/run.ts`, `tests/integration/latency.test.ts`, `package.json`, `docs/architecture.md` (OWASP mapping section only).
- **Non-goals:** No threshold changes. No `src/` changes. No claim of OWASP certification.
- **Acceptance gate:**
  - Real output shows 30/30 adversarial cases blocked, benign at most 1/20 flagged and 0/20 rejected, and local and CI p95 at most 150 ms (`latency.test.ts`).
  - Every MCP01 to MCP10 row names a control and an existing, passing test. For MCP01, MCP02, MCP07, and MCP10 each proof test fails when its control is removed. Official titles (especially MCP06 dual naming) stay TO VERIFY until checked on owasp.org.
- **Blocked by (open points):** OP7, OQ17, OQ18.
- **Introduces dependencies:** none.

### 4.3 Developer and operator docs, license re-audit

- **Objective:** Document setup, token lifecycle, approval and cancel operation (including the separate-OS-user requirement), and the demo; re-run the license audit.
- **Depends on:** 4.2.
- **Allowed files:** `README.md`, `docs/operations.md`, `docs/third-party.md`, `docs/status.md`, `docs/plan.md`, `tasks/BACKLOG.md`.
- **Non-goals:** No code changes. No deploy. No invented URLs, counts, or hashes.
- **Acceptance gate:**
  - A fresh Checker checks each documented command against `package.json` and the Card 4.1 output.
  - License audit: no automated test. A fresh Checker checks that `docs/third-party.md` gives every dependency a license and a mark.
  - `docs/status.md` pairs Checked with NOT tested and lists any remaining open questions.
- **Blocked by (open points):** none.
- **Introduces dependencies:** none.

## Dependencies to approve

Each row needs Overlord approval before install (`CLAUDE.md` sections 4 and 11). Versions not given in the spec are `TBD`.

| Card | Dependency | Version | Note |
| --- | --- | --- | --- |
| 1.1 | `typescript` | TBD (spec refers to TS 6.0+) | dev |
| 1.1 | `@types/node` | TBD | dev |
| 1.1 | `vitest` | TBD | dev |
| 1.2 | `pg` | TBD | runtime |
| 1.2 | `@types/pg` | TBD | dev, proposal |
| 1.3 | `@modelcontextprotocol/server` | 2.6.0 | runtime |
| 1.3 | `@modelcontextprotocol/node` | TBD | runtime |
| 1.3 | `@modelcontextprotocol/client` | TBD | dev, proposal; name TO VERIFY |
| 1.3 | `libpg-query` | TBD (npm latest 18.3.0; pin TO VERIFY) | runtime |
| 1.3 | `zod` | 4.6.7 | runtime |
| 1.3 | Inspector CLI | TBD | dev; package name TO VERIFY |

Outside npm: PostgreSQL 16/17 (local from 1.2, CI from 3.3). The Neon free tier is an optional dev database (limits and cold start TO VERIFY) and creating an account needs Overlord sign-off.
