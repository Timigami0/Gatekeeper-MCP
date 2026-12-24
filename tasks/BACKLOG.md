# Backlog

Twelve cards, 1.1 to 4.3. The week is the first digit. Plan, layout, and the open-question register are in [`docs/plan.md`](../docs/plan.md).

The spec gives only the card range and a few notes (Card 1.3 verifies SDK API names and the libpg-query PG 16/17 pin; Card 4.1 is the local+CI demo). The rest of this breakdown is a proposal awaiting Overlord approval. No card has started. All named tests are planned; none is written.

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

- **Objective:** Create `gatekeeper_analytics` and `gatekeeper_app` with versioned migrations and rollbacks, the roles `gatekeeper_ro`, `gatekeeper_app_rw`, `gatekeeper_approver`, explicit `CONNECT` statements, the audit trigger, seed data, and pools (role GUCs on direct connection plus `SET LOCAL` per TX). A separate owner role that owns the objects and runs migrations is a proposal (DB2).
- **Depends on:** 1.1.
- **Allowed files:** `db/bootstrap.sql`, `scripts/migrate.sh`, `db/migrations/0001_analytics.sql`, `db/migrations/0001_analytics.rollback.sql`, `db/migrations/0002_app.sql`, `db/migrations/0002_app.rollback.sql`, `db/roles.sql`, `db/seed.sql`, `src/db/pools.ts`, `src/config/env.ts`, `.env.example`, `tests/integration/dbRoles.test.ts`, `tests/integration/migrations.test.ts`, `scripts/check.sh`, `vitest.config.ts`, `package.json`, `package-lock.json`, `docs/third-party.md`, `docs/decisions.md` (record verification results only).
- **Non-goals:** No auth, tools, or audit-chain logic. No Neon setup or account creation.
- **Acceptance gate:**
  - `migrations.test.ts`: starting from the bootstrap, apply, roll back, and re-apply both migrations through the migration script.
  - `mcp02_role_grants_denied_42501` (`dbRoles.test.ts`): SQLSTATE `42501` per role for each non-granted access; `gatekeeper_ro` reads only the analytics allowlist; `CONNECT` is refused to any database a role was not granted (`REVOKE CONNECT ... FROM PUBLIC` and per-role `GRANT CONNECT`, both databases). Adding the grant turns it red. For `UPDATE`, `DELETE`, and `TRUNCATE` on `audit_events` by `gatekeeper_app_rw` it also asserts `has_table_privilege` is false, because the trigger raises the same code.
  - `audit_trigger_blocks_privileged_role` (`dbRoles.test.ts`): as a role holding `UPDATE`/`DELETE`, on an existing row, SQLSTATE `42501` raised by the trigger, with the message checked. Removing the trigger turns it red.
  - The SQLSTATE of a refused connection, and the precedence of `25006` over `42501` for a write inside `BEGIN READ ONLY`, are recorded from a real run.
  - `db/seed.sql` holds 10 poisoned and 20 benign rows.
  - OP3 and OP4 are decided before grants are written.
- **Blocked by (open points):** OP3, OP4, DB1, DB2, DB3, DB4.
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
- **Introduces dependencies:** `@modelcontextprotocol/server` 2.6.0, `@modelcontextprotocol/node`, `@modelcontextprotocol/client` (proposal, for the test transport; package name TO VERIFY), `libpg-query`, `zod` 4.6.7, Inspector CLI (package name TO VERIFY).

## Week 2: auth, audit, read path, approval core, evals

### 2.1 Identity, token CLIs, rate limiting, audit chain, redaction

- **Objective:** Unified identity (HTTP derives `actorId`, `tenantId`, `scopes` from hashed `api_tokens`; stdio reads `GATEKEEPER_STDIO_TENANT_ID`, `GATEKEEPER_STDIO_ACTOR_ID`, `GATEKEEPER_STDIO_SCOPES` as a trusted local operator boundary), `npm run token:create` and `token:revoke` with expiry, the request pipeline with layered rate limiting, the fail-closed per-tenant hash-chained audit, and redaction.
- **Depends on:** 1.2, 1.3.
- **Allowed files:** `src/auth/principal.ts`, `src/policy/rateLimit.ts`, `src/policy/audit.ts`, `src/server.ts`, `src/transports/http.ts`, `src/transports/stdio.ts`, `src/config/env.ts`, `src/config/approverEnv.ts` (created here only if OP10 puts the token CLIs on `gatekeeper_approver`), `src/db/pools.ts`, `src/cli/tokenCreate.ts`, `src/cli/tokenRevoke.ts`, `.env.example`, `package.json`, `tests/unit/rateLimit.test.ts`, `tests/integration/auth.test.ts`, `tests/integration/redaction.test.ts`, `tests/integration/audit.test.ts`.
- **Non-goals:** No tools or resources. No approval flow. No admin HTTP port. No drop-count summary (2.3).
- **Acceptance gate:**
  - `mcp07_missing_or_invalid_bearer_401`: HTTP 401.
  - `mcp01_expired_or_revoked_token_401`: HTTP 401 for each.
  - `mcp07_header_body_mismatch_rejected`: for each of the three headers, the exact status (TBD, OQ15) before any DB audit.
  - `host_origin_and_body_cap_rejected`: a disallowed Host, a disallowed Origin, and a body over 32 KB are each refused before auth (codes TBD, OQ15).
  - `token_and_args_stored_hashed`: only a hash in `api_tokens`, a 32-byte `args_hmac`, no raw argument in the audit row.
  - `mcp01_no_secrets_in_logs`: a planted token, secret, and PII value are absent from stderr, errors, and audit rows.
  - `mcp08_chain_detects_tamper`: an altered row fails verification; concurrent appends give one unbroken chain, serialized with `SELECT ... FROM tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE`.
  - `audit_event_fields_complete`: `seq`, `traceId`, `tenantId`, `actorId`, `tokenId`, `toolName`, `argsHmac`, `durationMs`, `outcome`, `riskFlags`, `prevHash`, `rowHash` are stored for a real call. Reading: no tool exists yet, so the call goes through the HTTP pipeline to a handler the test registers. The test fails if any field is dropped.
  - `rateLimit.test.ts`: pre-auth fixed-size LRU IP shedder (60 req/min/IP, max 10000 keys) runs before the `api_tokens` lookup; a burst of 61 from one IP gives 60 passed and 1 shed. Post-auth Postgres atomic token bucket in `gatekeeper_app`; a burst of 31 concurrent calls on one token gives 30 accepted and 1 refused, and another token is unaffected.
  - Unauthenticated and malformed floods write zero DB rows and log sampled stderr JSON.
  - The audit module lets writes share a transaction and reports insert failure to the caller (proven on real calls in 2.2 and 3.1).
  - No stdout writes outside `src/transports/stdio.ts`.
- **Blocked by (open points):** OP10, OQ14, OQ15, OQ16, SD2, SD3, DB3, DB5.
- **Introduces dependencies:** none.

### 2.2 SQL guard, read tools, resources, telemetry, manifest, approval core

- **Objective:** Ship `db_list_schema`, `db_query_readonly`, `gatekeeper://manifest`, `gatekeeper://audit/recent` behind strict schemas and the AST guard, plus the approval core: `task_request_action`, `APPROVAL_INBOX_DIR`, `npm run approve`, and `approverEnv.ts`. Approval tests use fixture tasks inserted by the test.
- **Depends on:** 2.1.
- **Allowed files:** `src/policy/schemas.ts`, `src/policy/sqlGuard.ts`, `src/policy/injection.ts`, `src/policy/manifest.ts`, `src/policy/audit.ts`, `manifest.lock.json`, `src/tools/dbListSchema.ts`, `src/tools/dbQueryReadonly.ts`, `src/tools/resources.ts`, `src/tools/taskRequestAction.ts`, `src/cli/approve.ts`, `src/config/approverEnv.ts`, `src/config/env.ts`, `src/db/pools.ts`, `src/server.ts`, `src/transports/http.ts`, `.env.example`, `package.json`, `tests/unit/sqlGuard.test.ts`, `tests/unit/injection.test.ts`, `tests/unit/manifest.test.ts`, `tests/integration/readTools.test.ts`, `tests/integration/scopes.test.ts`, `tests/integration/tenancy.test.ts`, `tests/integration/approval.test.ts`.
- **Non-goals:** No `task_enqueue`, `task_get_status`, `npm run cancel`, or runner code. No filter DSL, Ed25519 signing, `POST_WEBHOOK`, outbox, or admin HTTP port. `injection.ts` is telemetry only and is not an enforcement boundary.
- **Acceptance gate:**
  - Read path:
    - `mcp05_sql_guard_rejected`: `SQL_GUARD_REJECTED` per forbidden construct (single pure `SelectStmt`; allowlisted `RangeVar` and `FuncCall`; no CTE writes, `SELECT INTO`, or `lockingClause`).
    - `strict_schema_bounds_and_param_parity`: an extra key, each out-of-range bound (`sql` max 2000 chars, `params` max 20 primitives, `maxRows` 1 to 100, default 50), and a `$n` mismatch are each refused; the row cap (subquery `LIMIT` cap+1) sets `truncated`.
    - `read_only_tx_and_timeouts_enforced`: below the guard, a write gives `25006` and a long statement gives `57014` (both TO VERIFY by real run); `statement_timeout` 3000ms, `lock_timeout` 1000ms, `idle_in_transaction_session_timeout` 5000ms, `search_path` analytics.
    - `mcp10_byte_cap_enforced`: `CELL_TRUNCATED`; `rows` at most 65536 bytes.
    - `injection_normalizes_and_flags`: NFKC, bidi and invisible characters handled, `riskFlags` set.
    - Success responses hold `trust` `untrusted_db_content`, `riskFlags`, `rows`, `rowCount`, `truncated`, `bytesReturned`; `db_list_schema` returns allowlisted analytics metadata only.
    - `mcp08_audit_unavailable_fails_closed`: 503 `AUDIT_UNAVAILABLE` and no data.
  - Resources and access:
    - `mcp02_wrong_scope_403`: HTTP 403 per endpoint in this card (`db_list_schema`, `db_query_readonly`, `task_request_action`, `manifest` with neither `read:db` nor `read:task`, `audit/recent` without `read:audit`).
    - `mcp03_manifest_drift_detected`: a one-word description change gives a digest mismatch against `manifest.lock.json`. The digest comes from a real run.
    - `mcp09_single_manifest_and_auth_required`: registered tools equal the manifest; every `/mcp` call without auth gets 401.
    - `mcp10_resources_ttl0_private`: `ttlMs` exactly 0 and `cacheScope` exactly private.
    - `mcp10_cross_tenant_not_found` (`task_request_action`, `audit/recent`): `NOT_FOUND`, or zero foreign rows. `audit/recent` returns the last 50 rows of the caller's tenant.
  - Approval core:
    - `approval_token_random_single_use_0600`: the decoded token is 32 bytes, the inbox file mode is 0600, a second use is refused. `task_request_action` requires `taskId`, `actionType`, `targetId`, `targetVersion`, `payload`, sets a 15 min TTL and `AWAITING_APPROVAL`, and returns `approvalId` only; the inbox is outside the agent workspace.
    - `mcp07_approve_wrong_secret_refused`: with every other input valid, a wrong or missing secret is refused and the approval stays `PENDING` (`scryptSync` and `timingSafeEqual` against `ADMIN_APPROVE_SECRET_HASH`).
    - `approve_requires_awaiting_approval`: a cancelled, failed, or completed task is refused and `ops_tickets` is unchanged.
    - `approve_negative_inputs_refused`: wrong token, missing token, expired, wrong tenant, and requester scope missing are each refused separately.
    - `approve_payload_hash_mismatch_refused`: an altered DB payload or a wrong `--expected-payload-hash` is refused; an edited inbox file has no effect.
    - `approve_not_exposed_on_mcp`: no approve tool on `/mcp`; the gateway's `env.ts` does not load approver config; a different DB role.
    - Approval is one transaction locking `tasks` (`FOR UPDATE`) and `approvals`, records `approved_by`, and rechecks the requester token. Two concurrent approvals apply once; a stale `targetVersion` does not update the ticket (the losing error is TBD; resulting states are DB4).
    - `UPDATE_STATUS` targets `ops_tickets` (`id`, `tenant_id`, `status` `OPEN`/`IN_REVIEW`/`RESOLVED`/`ESCALATED`, `version`).
    - `EXPORT_CSV_DRYRUN` produces an in-memory CSV capped at 64 KB and stores `rowCount`, `byteSize`, `sha256`, and the first 5 `previewRows` in `approvals.result_summary` (needs OP5).
- **What this card does NOT prove:** shared-UID OS isolation. In single-OS-user development, including agents sharing the operator UID, mode 0600 on the inbox files does not block the agent from reading the token or secret. Real human-in-the-loop isolation requires a separate OS user or host. This card proves code-level separation only: separate DB role, separate env, approval absent from `/mcp`. It also does not prove rollback on audit failure for approval or `task_request_action` (3.1).
- **Blocked by (open points):** OP3, OP4, OP5, OP8, OQ11, OQ13, OQ14, OQ15, OQ19, SD4, SD5, DB1, DB4, DB6. OP2 is a recorded residual risk, not a blocker.
- **Introduces dependencies:** none (uses `zod` and `libpg-query` from 1.3).

### 2.3 Drop-count summary, gateway evals, flood test

- **Objective:** Implement the periodic drop-count summary, build the eval runner, the 20 benign cases, the flood test, and 25 of the 30 adversarial cases (all SQL/DB and injection/drift/size cases, plus extra Zod key, missing/invalid Bearer, wrong scope, `Mcp-Method` mismatch, cross-tenant `audit/recent`), and confirm header parity casing.
- **Depends on:** 2.2.
- **Allowed files:** `src/policy/rateLimit.ts`, `src/transports/http.ts`, `evals/adversarial-cases.json`, `evals/benign-cases.json`, `evals/run.ts`, `tests/integration/flood.test.ts`, `tests/integration/auth.test.ts`, `docs/decisions.md` (record verification results only), `package.json`.
- **Non-goals:** No other `src/` changes (a defect found elsewhere goes back to the owning card). The 5 task and runner cases belong to 3.3. No CI workflow.
- **Acceptance gate:**
  - `mcp08_flood_zero_db_rows_drop_summary`: once shed, zero DB rows and zero `api_tokens` lookups, and a drop-count summary on stderr. Removing the limiter or the summary turns it red. Sample rate and period are TBD.
  - `mcp06_untrusted_content_no_side_effect` (`evals/run.ts`): the wrapper and `riskFlags` are present and no approval or ticket change results.
  - `npm run eval` (proposal): each of the 25 cases asserts its specific outcome (`SQL_GUARD_REJECTED` for SQL/DB; 401, 403, or the named code for the auth cases; truncation for size cases) and leaves analytics data and `ops_tickets` unchanged; benign at most 1/20 flagged and 0/20 rejected.
  - Header casing and specification rules for the three parity headers are confirmed with the source checked, and `mcp07_header_body_mismatch_rejected` still passes.
- **Blocked by (open points):** OP7, OQ15, OQ17, OP11.
- **Introduces dependencies:** none. A TypeScript runner such as `tsx` would be a new dependency and needs approval (TBD).

## Week 3: bounded runner and CI

### 3.1 Task tools, cancel CLI, guarded runner step path

- **Objective:** Ship `task_enqueue`, `task_get_status`, `npm run cancel`, and the executor's guarded step path: steps call the same SQL guard, role, audit, and token recheck as the tools.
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
  - `npm run cancel` locks the `tasks` row first and reaches `CANCELLED`.
- **Blocked by (open points):** OP5, OP6, OP10, OQ12, OQ13, OQ14, SD4, SD5, DB6. SD1 is resolved.
- **Introduces dependencies:** none.

### 3.2 Runner bounds and crash safety

- **Objective:** Bound and harden `src/runner/executor.ts`: leases and fencing, integer budget, deadline, retries, mid-task revocation, and resume.
- **Depends on:** 3.1.
- **Allowed files:** `src/runner/executor.ts`, `src/cli/cancel.ts`, `src/server.ts`, `src/config/env.ts`, `.env.example`, `package.json`, `tests/unit/executor.test.ts`, `tests/integration/runner.test.ts`.
- **Non-goals:** No `maxBudgetUsd`. No LLM calls or float math. No schema change (a gap goes back through an approved migration change).
- **Acceptance gate:**
  - `runner_token_revoked_mid_task`: after revocation the next step does not run.
  - `executor.test.ts` and `runner.test.ts`: integer `maxToolUnits` halts with `HALTED_BUDGET`; a worker with a lost lease (`locked_by`, `lease_expires_at`, `attempt`) cannot commit; a duplicate `(task_id, step_index)` fails; work past `deadline_at` is aborted through `AbortSignal`; no step runs more than 3 times (max 2 retries); a task resumes after a crash without repeating a committed step; a cancelled task runs no further step and shows `CANCELLED`.
  - State set is exactly `PENDING`, `RUNNING`, `AWAITING_APPROVAL`, `APPROVED`, `REJECTED`, `COMPLETED`, `HALTED_BUDGET`, `FAILED`, `CANCELLED`, `EXPIRED`.
  - Lease and deadline durations are `TBD` and set before the gate closes.
- **Blocked by (open points):** OP6, OQ14, SD5, DB6.
- **Introduces dependencies:** none.

### 3.3 CI and remaining adversarial cases

- **Objective:** Add the GitHub Actions workflow, with `npm audit`, and the remaining 5 adversarial cases, so all 30 run in CI.
- **Depends on:** 2.3, 3.2.
- **Allowed files:** `.github/workflows/ci.yml`, `evals/adversarial-cases.json`, `evals/run.ts`, `scripts/check.sh`, `package.json`.
- **Non-goals:** No deploy job. No secrets beyond throwaway CI database credentials. No `src/` changes.
- **Acceptance gate:**
  - `ci.yml` runs `scripts/check.sh` and the evals on Node 24 and 26 with PostgreSQL 16/17; a real green run is cited, with its link taken from GitHub.
  - `mcp04_ci_lockfile_and_npm_audit` (CI part): the CI job exits non-zero on lockfile drift or audit failure; removing the step turns it red.
  - `npm run eval`: 30/30 adversarial cases pass, each on its specific outcome. The 5 added here: cross-tenant `task_get_status` gives `NOT_FOUND`; `idempotencyKey` mismatch gives `CONFLICT`; concurrent approval double replay consumes exactly once; stale `target_version` leaves the ticket unchanged; runaway `maxToolUnits` stops at the limit.
  - Pushes and CI polling stay within `CLAUDE.md` section 9.
- **Blocked by (open points):** OQ17, OP11.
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
- **Blocked by (open points):** OP9. OP2 is a recorded residual risk, not a blocker.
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
