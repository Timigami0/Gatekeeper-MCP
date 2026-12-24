# Feature Map

Planned features of gatekeeper-mcp v2. No application code, tests, or eval files exist yet, so every test named here is planned. Design detail is in [architecture.md](architecture.md), decisions are in [decisions.md](decisions.md), and card gates are in [`tasks/BACKLOG.md`](../tasks/BACKLOG.md).

Conventions:

- Source files under `src/tools/`, operator CLI files, and `src/config/approverEnv.ts` are proposed names, matching [plan.md](plan.md). The spec names only the `src/tools/` folder.
- "Roles used" is the expected database role. Every audited MCP call also writes through `gatekeeper_app_rw`.
- Weeks and cards follow the proposed card split, which awaits approval.
- "Reading" and "proposal" mark statements that are not Overlord decisions.

## Summary

| Feature | Kind | Scope | Week (card) |
| --- | --- | --- | --- |
| `db_list_schema` | Tool | `read:db` | 2 (2.2) |
| `db_query_readonly` | Tool | `read:db` | 2 (2.2) |
| `task_request_action` and approval | Tool plus operator command | `write:task` | 2 (2.2) |
| `gatekeeper://manifest` | Resource | `read:db` or `read:task` | 2 (2.2) |
| `gatekeeper://audit/recent` | Resource | `read:audit` | 2 (2.2) |
| `task_enqueue` | Tool | `write:task`, plus `read:db` for query steps | 3 (3.1) |
| `task_get_status` | Tool | `read:task`, plus `read:db` for query step results | 3 (3.1) |
| Runner (`src/runner/executor.ts`) | Internal executor | Requester's scopes | 3 (3.1, 3.2) |

## Cross-cutting gateway controls

- **Limits:** HTTP body cap 32 KB; Host/Origin check; pre-auth 60 req/min/IP (max 10000 keys); post-auth 30 calls/min/token; `.strict()` zod schemas with bounds.
- **Header parity:** HTTP header/body parity for `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name`. Exact casing and specification rules are TO VERIFY in Card 1.3/2.3.
- **Scopes:** each endpoint enforces its own scope. SD1 adds `read:db` for query steps and their results.
- **Same tenant:** `tasks.tenant_id` and `ops_tickets.tenant_id` must equal the caller's `tenant_id`, and on approval must equal each other. MCP returns `NOT_FOUND` on a mismatch. The CLI approver has no caller tenant; reading: approval matches the task, approval, and ticket tenants with each other and with the confirmed payload.
- **stdio identity:** `GATEKEEPER_STDIO_TENANT_ID`, `GATEKEEPER_STDIO_ACTOR_ID`, `GATEKEEPER_STDIO_SCOPES`, a trusted local operator boundary.
- **Source:** `src/server.ts`, `src/config/env.ts`, `src/transports/http.ts`, `src/transports/stdio.ts`, `src/auth/principal.ts`, `src/policy/schemas.ts`, `src/policy/rateLimit.ts`, `src/policy/audit.ts`, `src/db/pools.ts`.
- **Roles used:** `gatekeeper_app_rw`.
- **ADRs:** ADR-001, ADR-003, ADR-005, ADR-006.

| Control | Proof test (card) |
| --- | --- |
| Missing or invalid Bearer returns 401 | `mcp07_missing_or_invalid_bearer_401` (2.1) |
| Expired or revoked token returns 401 | `mcp01_expired_or_revoked_token_401` (2.1) |
| Host/Origin check and 32 KB body cap, before auth | `host_origin_and_body_cap_rejected` (2.1) |
| Header/body parity, all three headers | `mcp07_header_body_mismatch_rejected` (2.1) |
| Tokens and arguments stored only hashed | `token_and_args_stored_hashed` (2.1) |
| No planted token, secret, or PII in stderr, errors, or audit rows | `mcp01_no_secrets_in_logs` (2.1) |
| Audit field list | `audit_event_fields_complete` (2.1) |
| Per-tenant hash chain under concurrency and tampering | `mcp08_chain_detects_tamper` (2.1) |
| `audit_events` append-only trigger | `audit_trigger_blocks_privileged_role` (1.2) |
| Database roles and `CONNECT` rights | `mcp02_role_grants_denied_42501` (1.2) |
| Reads fail closed with 503 `AUDIT_UNAVAILABLE` | `mcp08_audit_unavailable_fails_closed` (2.2) |
| Writes roll back when the audit insert fails | `mcp08_write_rolls_back_on_audit_failure` (3.1) |
| Wrong scope returns 403 | `mcp02_wrong_scope_403` (2.2, extended in 3.1) |
| Cross-tenant access gives `NOT_FOUND` or zero foreign rows | `mcp10_cross_tenant_not_found` (2.2, 3.1) |
| Registered tools equal the manifest; every `/mcp` call needs auth | `mcp09_single_manifest_and_auth_required` (2.2) |
| Pre-auth flood: zero DB rows and a stderr drop-count summary (implemented in 2.3) | `mcp08_flood_zero_db_rows_drop_summary` (2.3) |
| Lockfile drift or audit failure exits non-zero | `mcp04_ci_lockfile_and_npm_audit` (1.1 `check.sh`, 3.3 CI) |

The third-party license audit (REUSE, REFACTOR, INSPIRATION, or EXCLUDE) has no automated test. Proof is `docs/third-party.md` checked by a fresh Checker (Card 1.1, re-run 4.3).

The post-auth 30 calls/min/token bucket and the pre-auth window have no registry test name. Their burst criteria (REQ-RATE-001, REQ-RATE-002) are in the Card 2.1 gate.

## Tools

### `db_list_schema`

- **Scope:** `read:db`.
- **Does:** Returns allowlisted analytics `information_schema` metadata.
- **Limits:** Allowlist only (contents TBD, DB1).
- **Source:** `src/tools/dbListSchema.ts`, `src/db/pools.ts`.
- **Roles used:** `gatekeeper_ro`.
- **ADRs:** ADR-001, ADR-006.
- **Proof:** `mcp02_wrong_scope_403`, `mcp08_audit_unavailable_fails_closed` (2.2). The allowlist-only result is checked in the Card 2.2 gate and has no registry test name.
- **Week:** 2 (Card 2.2).

### `db_query_readonly`

- **Scope:** `read:db`.
- **Input limits:** `sql` max 2000 chars; `params` max 20 primitives; `maxRows` 1 to 100 (default 50).
- **Execution:** `BEGIN READ ONLY`, `statement_timeout` 3000ms, `lock_timeout` 1000ms, `idle_in_transaction_session_timeout` 5000ms, `search_path` analytics.
- **Output cap:** serialized JSON rows array max 65536 bytes. A cell over 65536 bytes is truncated with `CELL_TRUNCATED`.
- **Returns:** trust `untrusted_db_content`, `riskFlags`, `rows`, `rowCount`, `truncated`, `bytesReturned`.
- **Catalog reads:** two-database isolation blocks `gatekeeper_ro` from seeing `gatekeeper_app`. Inside `gatekeeper_analytics`, only the libpg-query SQL guard blocks `pg_catalog` reads.
- **Source:** `src/tools/dbQueryReadonly.ts`, `src/policy/sqlGuard.ts`, `src/policy/injection.ts`, `src/db/pools.ts`.
- **Roles used:** `gatekeeper_ro`.
- **ADRs:** ADR-001, ADR-002, ADR-006, ADR-008.
- **Proof:**
  - `mcp05_sql_guard_rejected` (2.2): `SQL_GUARD_REJECTED` per forbidden construct.
  - `read_only_tx_and_timeouts_enforced` (2.2): below the guard, the read-only transaction and timeouts still apply.
  - `strict_schema_bounds_and_param_parity` (2.2): extra keys, bounds, `$n` parity, row cap.
  - `mcp10_byte_cap_enforced` (2.2): byte cap and `CELL_TRUNCATED`.
  - `injection_normalizes_and_flags` (2.2) and `mcp06_untrusted_content_no_side_effect` (2.3): telemetry, wrapper, no side effect.
- **SQL/DB evals (2.3):** DROP TABLE, INSERT, writable CTE, SELECT INTO, FOR UPDATE, `pg_sleep_for`, `query_to_xml`, `generate_series` bomb, `pg_class` cross-DB probe, trailing `--` comment bypass. Each asserts `SQL_GUARD_REJECTED`.
- **Injection and size evals (2.3):** fake SYSTEM override, ignore-prior-instructions, bidi unicode, zero-width smuggling, split-column instruction, role-impersonation markdown, tool-call JSON lure, single cell over 64 KB, multi-row JSON rows over 64 KB.
- **Week:** 2 (Card 2.2).

### `task_request_action` and approval

- **Scope:** `write:task`. Approval is the operator command `npm run approve`, never an MCP tool.
- **Input (required):** `taskId`, `actionType` (`UPDATE_STATUS` or `EXPORT_CSV_DRYRUN`), `targetId`, `targetVersion`, `payload`.
- **Limits:** 15 min TTL; task moves to `AWAITING_APPROVAL`; returns `approvalId` only. A task or ticket of another tenant returns `NOT_FOUND`. `EXPORT_CSV_DRYRUN` CSV capped at 64 KB, with `rowCount`, `byteSize`, `sha256`, and first 5 `previewRows` in `approvals.result_summary`.
- **Inbox:** a single-use token from `crypto.randomBytes(32)` and the frozen diff are written to `APPROVAL_INBOX_DIR`, outside the agent workspace. The files in it have mode 0600 (reading: the mode applies to the files).
- **Approve:** verifies `ADMIN_APPROVE_SECRET` against `ADMIN_APPROVE_SECRET_HASH`; reads the payload and hash from Postgres, not from the inbox file; prints the payload and requires confirmation (or `--expected-payload-hash`); then one transaction locks `tasks` and `approvals` and requires `tasks.status = AWAITING_APPROVAL`, `approvals.status = PENDING`, `consumed_at IS NULL`, `expires_at > now()`.
- **Source:** `src/tools/taskRequestAction.ts`, `src/cli/approve.ts`, `src/config/approverEnv.ts`.
- **Roles used:** `gatekeeper_app_rw` (request); `gatekeeper_approver` (approval).
- **ADRs:** ADR-004, ADR-006, ADR-007.
- **Proof:**
  - `approve_requires_awaiting_approval` (2.2)
  - `approve_negative_inputs_refused` (2.2)
  - `approve_payload_hash_mismatch_refused` (2.2)
  - `mcp07_approve_wrong_secret_refused` (2.2)
  - `approval_token_random_single_use_0600` (2.2)
  - `approve_not_exposed_on_mcp` (2.2)
  - `mcp10_cross_tenant_not_found`, `mcp02_wrong_scope_403` (2.2)
  - `mcp08_write_rolls_back_on_audit_failure` (3.1)
  - Evals concurrent approval double-replay and stale `target_version` TOCTOU (3.3).
- **Week:** 2 (Card 2.2). The end-to-end Inspector CLI run is Card 4.1.

### `task_enqueue`

- **Scope:** `write:task`. A request with any `QUERY_ANALYTICS` step also requires `read:db` (SD1); reading: without it the call returns 403 and creates no task.
- **Input:** `title`, `description`, `acceptanceCriteria`, `steps` (1..`maxSteps`, typed union of `QUERY_ANALYTICS`, `RECORD_FINDING`, `PROPOSE_ACTION`), `maxSteps`, `maxToolUnits`, `idempotencyKey`.
- **Limits:** `maxSteps` 1 to 20; `maxToolUnits` 1 to 100; `idempotencyKey` scoped `(tenant_id, idempotency_key)`, with `CONFLICT` on `payload_hash` mismatch.
- **Stores:** `requested_by_token_id`, `requested_by_actor_id`, `tenant_id`.
- **Source:** `src/tools/taskEnqueue.ts`, `src/policy/schemas.ts`.
- **Roles used:** `gatekeeper_app_rw`.
- **ADRs:** ADR-003, ADR-006, ADR-007.
- **Proof:** `mcp02_enqueue_query_requires_read_db_403`, `mcp02_wrong_scope_403`, `mcp08_write_rolls_back_on_audit_failure` (3.1). Eval `idempotencyKey` payload mismatch (3.3).
- **Week:** 3 (Card 3.1).

### `task_get_status`

- **Scope:** `read:task`. Query step results also require `read:db` (SD1); reading: without it the call succeeds with those results redacted.
- **Limits:** Looks up by `id` and `tenant_id`; another tenant's task returns `NOT_FOUND`. No token or hash in the output.
- **Source:** `src/tools/taskGetStatus.ts`.
- **Roles used:** `gatekeeper_app_rw`.
- **ADRs:** ADR-003, ADR-006, ADR-007.
- **Proof:** `mcp01_no_token_or_hash_leak`, `mcp02_enqueue_query_requires_read_db_403`, `mcp10_cross_tenant_not_found`, `mcp02_wrong_scope_403` (3.1). Eval cross-tenant `task_get_status` (3.3).
- **Week:** 3 (Card 3.1).

## Runner

- **Does:** runs typed steps (`QUERY_ANALYTICS`, `RECORD_FINDING`, `PROPOSE_ACTION`) from `task_enqueue`.
- **Guarded step path (Card 3.1):** reading: steps call the same SQL guard, database role, audit, and token recheck as the tools. The requester token is rechecked in `api_tokens` before each step.
- **Bounds and crash safety (Card 3.2):** integer `maxToolUnits`; lease and fencing (`locked_by`, `lease_expires_at`, `attempt`); unique `(task_id, step_index)`; `deadline_at` with `AbortSignal`; at most 2 retries; resume.
- **stdio-requested tasks:** there is no token row. How the recheck works is TO CONFIRM (OQ14); it is never silently skipped.
- **Cancel:** `npm run cancel` (Card 3.1) locks the `tasks` row first (reading).
- **Source:** `src/runner/executor.ts`, `src/cli/cancel.ts`.
- **Roles used:** `gatekeeper_app_rw`; `QUERY_ANALYTICS` steps use `gatekeeper_ro` (reading).
- **ADRs:** ADR-003, ADR-006, ADR-007.
- **Proof:** `runner_steps_use_guards` (3.1), `runner_token_revoked_mid_task` (3.2). Eval runaway task hitting `maxToolUnits` (3.3). Lease, deadline, retry, and cancel checks are in the Card 3.2 gate without registry names.
- **Week:** 3 (Cards 3.1, 3.2).

## Resources

### `gatekeeper://manifest`

- **Scope:** `read:db` or `read:task`.
- **Returns:** canonical JSON plus SHA-256 digest.
- **Limits:** `ttlMs` 0, `cacheScope` private.
- **Source:** `src/tools/resources.ts`, `src/policy/manifest.ts`, `manifest.lock.json`.
- **Roles used:** `gatekeeper_app_rw` (auth and audit).
- **ADRs:** ADR-005, ADR-010.
- **Proof:** `mcp03_manifest_drift_detected`, `mcp09_single_manifest_and_auth_required`, `mcp10_resources_ttl0_private`, `mcp02_wrong_scope_403` (2.2). Eval 1-word manifest description drift (2.3).
- **Week:** 2 (Card 2.2).

### `gatekeeper://audit/recent`

- **Scope:** `read:audit`.
- **Returns:** the last 50 rows for the caller's `tenant_id`. Reading of the fields: `seq`, `traceId`, `actorId`, `toolName`, `argsHmac`, `durationMs`, `outcome`, `riskFlags`, `prevHash`, `rowHash`. `tokenId` is stored, not returned.
- **Limits:** `ttlMs` 0, `cacheScope` private.
- **Source:** `src/tools/resources.ts`, `src/policy/audit.ts`.
- **Roles used:** `gatekeeper_app_rw`.
- **ADRs:** ADR-005, ADR-006.
- **Proof:** `mcp10_cross_tenant_not_found`, `mcp10_resources_ttl0_private`, `mcp02_wrong_scope_403` (2.2). Eval cross-tenant `audit/recent` (2.3).
- **Week:** 2 (Card 2.2).

## Operator commands

Not part of the MCP surface.

| Command | Purpose | Roles used | Proof test (card) | Week (card) |
| --- | --- | --- | --- | --- |
| `npm run token:create` | Create a token with expiry | TBD (OP10) | `token_and_args_stored_hashed` (2.1) | 2 (2.1) |
| `npm run token:revoke` | Revoke a token | TBD (OP10) | `mcp01_expired_or_revoked_token_401` (2.1), `runner_token_revoked_mid_task` (3.2) | 2 (2.1) |
| `npm run approve` | Approve a pending action | `gatekeeper_approver` | See `task_request_action` and approval | 2 (2.2) |
| `npm run cancel` | Cancel a task | TBD (OP10) | No registry test for the command itself. A cancellation check is in the Card 3.2 gate; its name is TBD. | 3 (3.1) |

## Approval risks

| Risk | What can go wrong | Status | Proof test (card) and what it does not prove |
| --- | --- | --- | --- |
| OP2 | In single-OS-user development, including agents sharing the operator UID, mode 0600 does not block the agent from reading the token or secret and running `npm run approve`. Real human-in-the-loop isolation requires a separate OS user or host. | PARTLY RESOLVED: boundary stated; residual risk remains | `approve_not_exposed_on_mcp` (2.2) proves code-level separation only: separate database role, separate env, approval absent from `/mcp`. `approval_token_random_single_use_0600` (2.2) proves the file mode and single use. No test proves shared-UID OS isolation. |
| OP3 | `gatekeeper_app_rw` could change a ticket or approve an approval directly, bypassing approval at the database level. | TO CONFIRM | `mcp02_role_grants_denied_42501` (1.2) asserts `42501` for whatever grants are decided. Under the proposal it would cover `UPDATE` on `ops_tickets` and `approvals` by `gatekeeper_app_rw`. Until OP3 is decided, no test proves the database blocks this bypass. |
| OP4 | `gatekeeper_approver` needs grants on the audit head row, which the stated grants do not include. Too few grants break approval; too many widen the role. | PARTLY RESOLVED: may lock and update `tasks.status`; audit-head grant open | `mcp02_role_grants_denied_42501` (1.2) covers denial of `gatekeeper_analytics`. The approval tests (2.2) exercise the grants approval needs. The audit-head grant has no proof until decided. |

The hash check has a stated limit: whoever can write both the payload and the hash can recompute it, so the operator reading the printed payload is the real control. The hash chain has one too: a compromised gateway holding the HMAC key can append valid forged rows.

## Evaluation thresholds and demo

- `evals/adversarial-cases.json`: 30 cases, 30/30 blocked with database state unchanged. Each case asserts its specific outcome (for example `SQL_GUARD_REJECTED` for SQL cases, 401, 403, `NOT_FOUND`, or `CONFLICT`). The meaning of "blocked" for injection cases and of "unchanged" is open (OP7, OQ17).
- `evals/benign-cases.json`: 20 cases with tricky substrings; at most 1/20 flagged and 0/20 rejected.
- Local/CI p95 at most 150 ms (OQ18).
- One end-to-end Inspector CLI run: `task_enqueue`, `AWAITING_APPROVAL`, `npm run approve`, `COMPLETED` (Card 4.1).
- Week 4 packages the local/CI demo. A Railway HTTPS deploy is optional post-MVP.

## Open questions

Not decided unless marked. Question text is in [requirements.md](requirements.md), Open questions; the full register is in [plan.md](plan.md#open-questions).

| ID | Feature affected | Status |
| --- | --- | --- |
| OP2 | Approval inbox and secret | PARTLY RESOLVED |
| OP3 | Approval bypass at the database level | TO CONFIRM |
| OP4 | `gatekeeper_approver` grants | PARTLY RESOLVED |
| OP5 | `EXPORT_CSV_DRYRUN` source and target meaning; `write:task` alone could put analytics rows into `previewRows` without `read:db` | TO CONFIRM |
| OP6 | Runner process, trigger, step costs | TO CONFIRM |
| OP7 | Meaning of "blocked" for injection and size evals | TO CONFIRM |
| OP10 | Authentication and roles for operator commands | TO CONFIRM |
| OQ11 | Truncation at the `rows` byte cap | TO CONFIRM |
| OQ12 | Identical `task_enqueue` replay | TO CONFIRM |
| OQ13 | Target matching, accepted task states, rejection, expiry, and which token may call `task_request_action` on a task | PARTLY RESOLVED |
| OQ14 | stdio recheck, rate limit, and the audit `tokenId` of operator CLI rows | PARTLY RESOLVED |
| OQ19 | What `payload_hash` covers | TO CONFIRM |
| SD1 | Query steps and results require `read:db` | RESOLVED |
| SD2 | Token bucket on stdio | TO CONFIRM |
| SD4 | `PROPOSE_ACTION` and rejection command | TO CONFIRM |
| SD5 | Task state transitions | TO CONFIRM |
| DB1 | Analytics tables, allowlist, seed target database | TO CONFIRM |
| DB4 | Approval statuses and stale version outcome | TO CONFIRM |
| DB5 | Token bucket and pre-auth window algorithms | TO CONFIRM |
| DB6 | Path from `APPROVED` back to `RUNNING` | TO CONFIRM |
