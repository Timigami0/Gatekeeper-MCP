# Requirements: gatekeeper-mcp v2

Source: the Overlord's patched v2 spec, amended by the Overlord's round 1 fix-round decisions. Repository rules in `CLAUDE.md` also apply.

Test names in backticks, with their card, are planned proof tests. None is written yet. "Reading" and "proposal" mark statements that are not Overlord decisions.

Markers:

- **TBD**: the value is not yet defined.
- **TO CONFIRM**: needs a decision, or is a reading that the spec does not state outright. OP, OQ, SD and DB IDs point to "Open questions".
- **TO VERIFY**: an external fact that has not been checked.

## 1. Product and user

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-PROD-001 | gatekeeper-mcp v2 is a security-hardened TypeScript MCP gateway and bounded task runner. | The delivered system has the endpoints in section 4 and the runner in section 9. |
| REQ-PROD-002 | The users are an internal engineering team and coding agents such as Claude Code. | The end-to-end run in REQ-EVAL-006 passes. Client compatibility: TO VERIFY (OP9). |
| REQ-PROD-003 | Users can inspect read-only PostgreSQL analytics and propose gated updates on `ops_tickets`. | Analytics access is read-only. No `ops_tickets` update is applied without an approval (section 6). |
| REQ-PROD-004 | The system prevents DB corruption, unauthorized prompt-injection side effects, runaway loops and auditable silent failures. | The criteria in section 12 pass. |

## 2. Delivery order

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-ORDER-001 | Gateway first: Weeks 1-2 harden the gateway, DB isolation, auth, audit and evals. | The plan schedules no runner wiring before this work. |
| REQ-ORDER-002 | Week 3 wires the bounded runner and CI. | The plan places both in Week 3. |
| REQ-ORDER-003 | Week 4 packages a local/CI demo (Card 4.1). Railway HTTPS deploy is optional, post-MVP, and needs Overlord sign-off. | The demo runs locally and in CI with no deployment. |
| REQ-ORDER-004 | `scripts/check.sh` is wired in Card 1.1. No stub may fake a pass. It runs `npm audit` from Card 1.1, and CI runs it from Card 3.3. | The script runs real checks and exits non-zero when one fails. Lockfile drift or an audit failure exits non-zero in `check.sh` and in CI (`mcp04_ci_lockfile_and_npm_audit`, Card 1.1 and 3.3). |
| REQ-ORDER-005 | Third-party code and dependencies are audited, including license, and marked REUSE, REFACTOR, INSPIRATION or EXCLUDE in Card 1.1. The audit is re-run for later dependencies. | Proposal: the record is `docs/third-party.md`. Every dependency present at the end of Card 1.1 has a license and one of the four marks, and each later dependency is added before it is accepted. No automated test: proof is `docs/third-party.md` checked by a fresh Checker (Card 1.1, re-run 4.3). |

## 3. Stack constraints

- **REQ-STACK-001** Node.js `^22.24.0 || ^24.24.0 || >=26.15.0` (Dec 7 2026 security releases). The range excludes 23.x, unpatched 24.x and 25.x. CI targets 24/26 because Node 22 EOL is April 2027. Accept: the declared engine range is this string and CI runs on 24 and 26.
- **REQ-STACK-002** Strict TypeScript (types node for TS 6.0+). Accept: strict mode is on and the type check passes.
- **REQ-STACK-003** `@modelcontextprotocol/server` 2.6.0, `@modelcontextprotocol/node` (version TBD; API names TO VERIFY in Card 1.3) and `node:http`. `express` is deferred. Accept: the manifest and lockfile match, and `express` is not a direct dependency.
- **REQ-STACK-004** Stateless 2026-07-28 target: a fresh server per HTTP request, and stdio rejects legacy handshakes. Accept: two HTTP requests share no server instance, and a legacy handshake on stdio is rejected. See OP9.
- **REQ-STACK-005** `zod` 4.6.7, with `.strict()` and bounds on input schemas. Accept: an unknown key or an out-of-bounds value is rejected (`strict_schema_bounds_and_param_parity`, Card 2.2).
- **REQ-STACK-006** `libpg-query` WASM (npm latest 18.3.0). PG 16/17 compatibility and the pinned version: TO VERIFY in Card 1.3. Accept: an exact version is pinned and the SQL guard tests pass on PG 16/17.
- **REQ-STACK-007** `pg` on PG 16/17. Accept: integration tests pass on the targeted PostgreSQL versions.
- **REQ-STACK-008** Tests use Vitest, `StreamableHTTPClientTransport` against handler fetch, and Inspector CLI. No `InMemoryTransport`. Accept: a search of the test sources finds no `InMemoryTransport`.
- **REQ-STACK-009** Infrastructure is local plus GitHub Actions CI ($0). Neon free is a dev option (limits and cold start TO VERIFY). Accept: every acceptance test can run without Neon or any paid service.
- **REQ-STACK-010** Config and secrets fail closed whenever `NODE_ENV` is not explicitly `'development'` (`src/config/env.ts`). Accept: with a required value missing and `NODE_ENV` unset, startup fails.

## 4. Endpoints

### 4.1 Tools

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-API-001 | `db_list_schema` requires scope `read:db` and returns allowlisted analytics `information_schema` metadata. The allowlist contents are TBD. | Only allowlisted objects appear. A token without `read:db` is refused with 403 (`mcp02_wrong_scope_403`, Card 2.2). |
| REQ-API-002 | `db_query_readonly` requires scope `read:db`. Parameters: `sql` max 2000 chars; `params` max 20 primitives; `maxRows` 1 to 100, default 50. | 2001 chars, 21 params, a non-primitive param, `maxRows` 0 and `maxRows` 101 are rejected. An omitted `maxRows` behaves as 50 (`strict_schema_bounds_and_param_parity`, Card 2.2). |
| REQ-API-003 | `db_query_readonly` runs in `BEGIN READ ONLY` with `statement_timeout` 3000ms, `lock_timeout` 1000ms, `idle_in_transaction_session_timeout` 5000ms and `search_path` `analytics`. | A test reads these settings inside the query transaction. A statement over 3000ms is cancelled. Below the guard, a write gives `25006` and a long statement `57014` (`read_only_tx_and_timeouts_enforced`, Card 2.2; codes TO VERIFY by real run). |
| REQ-API-004 | The SQL guard (`libpg-query` WASM AST) accepts only a single pure `SelectStmt` with allowlisted `RangeVar` and `FuncCall`, no CTE writes, no `SELECT INTO` and no `lockingClause`. | ADV-SQL-01 to 10 pass. Every guard rejection, including two statements in one `sql` string, returns `SQL_GUARD_REJECTED` (`mcp05_sql_guard_rejected`, Card 2.2). See OP8. |
| REQ-API-005 | The guard enforces `$1..$N` parity with `params` and applies a subquery `LIMIT` of cap+1. | A placeholder or param count mismatch, or a gap in numbering, is rejected. No more than `maxRows` rows are returned, and `truncated` shows that more existed (`strict_schema_bounds_and_param_parity`, Card 2.2). |
| REQ-API-006 | The serialized JSON `rows` array is at most 65536 bytes. A cell over 65536 bytes is truncated and marked `CELL_TRUNCATED`. | Measured `rows` never exceeds 65536 bytes, and an oversized cell is marked `CELL_TRUNCATED` (`mcp10_byte_cap_enforced`, Card 2.2). ADV-INJ-09 and ADV-INJ-10 pass. See OQ11. |
| REQ-API-007 | `db_query_readonly` returns `trust` (`untrusted_db_content`), `riskFlags`, `rows`, `rowCount`, `truncated` and `bytesReturned`. | Every success response has all six fields. |
| REQ-API-008 | `task_enqueue` requires scope `write:task`. Parameters: `title`, `description`, `acceptanceCriteria`, `steps` (typed union, 1..`maxSteps`), `maxSteps` 1 to 20, `maxToolUnits` 1 to 100, `idempotencyKey`. Text length bounds and return fields are TBD. A request with any `QUERY_ANALYTICS` step also requires `read:db` (REQ-AUTH-005). | Zero steps, more steps than `maxSteps`, `maxSteps` 0 or 21, `maxToolUnits` 0 or 101, a non-integer limit and an unknown step type are rejected. A token without `write:task` gets 403 (`mcp02_wrong_scope_403`, extended in Card 3.1). |
| REQ-API-009 | `idempotencyKey` is scoped to `(tenant_id, idempotency_key)`. A `payload_hash` mismatch returns `CONFLICT`. | A reused key with a different payload returns `CONFLICT` and creates no task. Two tenants can use the same key. The result of an identical replay is TO CONFIRM (OQ12). |
| REQ-API-010 | `task_get_status` requires scope `read:task`, filters `WHERE id AND tenant_id` and leaks no token or hash. Query step results also require `read:db` (REQ-AUTH-005). Return fields are TBD. | Another tenant's task id returns `NOT_FOUND` (`mcp10_cross_tenant_not_found`, Card 3.1). No response contains a token or a hash (`mcp01_no_token_or_hash_leak`, Card 3.1). |
| REQ-API-011 | `task_request_action` requires scope `write:task` and requires `taskId`, `actionType` (`UPDATE_STATUS` or `EXPORT_CSV_DRYRUN`), `targetId`, `targetVersion` and `payload`. Payload schemas are TBD. | A missing field or another `actionType` is rejected. A `taskId` or ticket `targetId` of another tenant returns `NOT_FOUND` (`mcp10_cross_tenant_not_found`, Card 2.2). A token without `write:task` gets 403 (`mcp02_wrong_scope_403`, Card 2.2). Whether a token other than the task's requester may call it on that task is open (OQ13). See OP5 and OQ13. |
| REQ-API-012 | `task_request_action` creates an approval with a 15 min TTL, sets `AWAITING_APPROVAL` and returns `approvalId` only. | The response holds `approvalId` and no token or diff. The target is unchanged. A forced audit failure rolls the request back (`mcp08_write_rolls_back_on_audit_failure`, Card 3.1). |

### 4.2 Resources

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-API-013 | `gatekeeper://manifest` requires `read:db` or `read:task` and returns canonical JSON plus its SHA-256 digest, with `ttlMs` 0 and `cacheScope` `private`. | Either scope is enough. A caller with neither scope gets 403 (`mcp02_wrong_scope_403`, Card 2.2). The digest matches the returned JSON. `ttlMs` is exactly 0 and `cacheScope` exactly `private` (`mcp10_resources_ttl0_private`, Card 2.2). |
| REQ-API-014 | `gatekeeper://audit/recent` requires `read:audit` and returns the last 50 rows for the caller's `tenant_id`, with `ttlMs` 0 and `cacheScope` `private`. Reading: each row returns `seq`, `traceId`, `actorId`, `toolName`, `argsHmac`, `durationMs`, `outcome`, `riskFlags`, `prevHash` and `rowHash`; `tokenId` is stored but not returned. | With more than 50 rows, the 50 newest are returned. No other tenant's row appears (`mcp10_cross_tenant_not_found`, Card 2.2). A token without `read:audit` gets 403 (`mcp02_wrong_scope_403`, Card 2.2). `ttlMs` and `cacheScope` are asserted by `mcp10_resources_ttl0_private` (Card 2.2). |
| REQ-API-015 | The manifest digest is a canonical sorted-key SHA-256 locked in `manifest.lock.json`. | Key order does not change the digest. A one-word description change does, and is detected (ADV-INJ-08, `mcp03_manifest_drift_detected`, Card 2.2). The registered tools equal the manifest, and every `/mcp` call without auth gets 401 (`mcp09_single_manifest_and_auth_required`, Card 2.2). |

## 5. Identity and token lifecycle

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-AUTH-001 | HTTP derives `actorId`, `tenantId` and `scopes` from hashed `api_tokens`. | Tokens are not stored in plaintext (`token_and_args_stored_hashed`, Card 2.1). A missing or invalid Bearer returns 401 (`mcp07_missing_or_invalid_bearer_401`, Card 2.1). Identity fields supplied by the client are not trusted. |
| REQ-AUTH-002 | stdio reads `GATEKEEPER_STDIO_TENANT_ID`, `GATEKEEPER_STDIO_ACTOR_ID` and `GATEKEEPER_STDIO_SCOPES`, and is an explicitly trusted local operator boundary. stdio has no token row; reading: the requester token ID and audit `tokenId` are NULL for stdio only. The later recheck for a stdio-requested task is TO CONFIRM (OQ14) and is never silently skipped. | stdio identity comes only from these three variables. With config missing outside development, startup fails. |
| REQ-AUTH-003 | Operator CLIs `npm run token:create` and `npm run token:revoke` manage creation, expiry and revocation. | A created token works. An expired or revoked token returns 401 (`mcp01_expired_or_revoked_token_401`, Card 2.1). Default lifetime: TBD. |
| REQ-AUTH-004 | Each endpoint enforces the scope given in section 4. | A valid token with the wrong scope returns 403 on every endpoint (`mcp02_wrong_scope_403`, Card 2.2, extended in 3.1). |
| REQ-AUTH-005 | `task_enqueue` containing any `QUERY_ANALYTICS` step, and `task_get_status` returning query step results, require `read:db` in addition to `write:task` or `read:task` respectively (else 403 / redact query results). Reading of the split: enqueue is refused; status succeeds with those results redacted. | Enqueue without `read:db` returns 403 and creates no task. `task_get_status` with `read:task` and without `read:db` succeeds with query step results redacted (`mcp02_enqueue_query_requires_read_db_403`, Card 3.1). |
| REQ-AUTH-006 | `tasks.tenant_id` and `ops_tickets.tenant_id` must equal the caller's `tenant_id`, and on approval must equal each other. MCP returns `NOT_FOUND` on a mismatch. Reading: the CLI approver has no caller tenant, so approval matches the task, approval and ticket tenants with each other and with the confirmed payload. | Cross-tenant `task_request_action` and `task_get_status` return `NOT_FOUND`, and tenant reads return zero foreign rows (`mcp10_cross_tenant_not_found`, Card 2.2 and 3.1). Approval across tenants is refused with `ops_tickets` unchanged (`approve_negative_inputs_refused`, Card 2.2). |
| REQ-AUTH-007 | `tasks` stores `requested_by_token_id`, `requested_by_actor_id` and `tenant_id`; `approvals` stores `approved_by`. `src/runner/executor.ts` and `npm run approve` recheck `api_tokens` (not revoked, not expired, required scopes present) before executing each step, and attribute every audit row accordingly. Reading: the required scopes are those of the step (`write:task`, plus `read:db` for `QUERY_ANALYTICS`). The source of the `approved_by` value is TBD. | After a token is revoked mid-task, the next step does not run (`runner_token_revoked_mid_task`, Card 3.2). Approval is refused when the requester no longer holds the required scope (`approve_negative_inputs_refused`, Card 2.2). |

## 6. Approval flow

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-APPR-001 | `task_request_action` writes a one-time token and a frozen diff to `APPROVAL_INBOX_DIR`, mode 0600, outside the agent workspace. The token is a single-use value from `crypto.randomBytes(32)`; the database stores its hash. | The file mode is 0600, the directory is outside the workspace, no MCP response contains the token, and a consumed token cannot be used again (`approval_token_random_single_use_0600`, Card 2.2). See REQ-APPR-010. |
| REQ-APPR-002 | `npm run approve` is the only approval path. It uses the `gatekeeper_approver` DB role, `ADMIN_APPROVE_SECRET` and a token hash check. | No MCP tool or HTTP port can approve, the gateway's `src/config/env.ts` does not load approver config, and the DB role differs (`approve_not_exposed_on_mcp`, Card 2.2). A wrong or missing token is refused (`approve_negative_inputs_refused`, Card 2.2). See OP3. |
| REQ-APPR-003 | Approval is a single DB transaction that locks both `tasks` (`FOR UPDATE`) and `approvals`, and requires `tasks.status = AWAITING_APPROVAL`, `approvals.status = PENDING`, `consumed_at IS NULL` and `expires_at > now()`. Reading: the `tasks` row is locked first, `npm run cancel` locks it first too, and the ticket change, task status and audit row are in the same transaction. | Approving a cancelled, failed or completed task is refused and leaves `ops_tickets` unchanged (`approve_requires_awaiting_approval`, Card 2.2). An expired approval is refused (`approve_negative_inputs_refused`, Card 2.2). Of two concurrent approvals, exactly one succeeds (ADV-AUTH-08). A forced audit failure rolls back the whole approval (`mcp08_write_rolls_back_on_audit_failure`, Card 3.1). |
| REQ-APPR-004 | `UPDATE_STATUS` targets `ops_tickets` (`id`, `tenant_id`, `status` ENUM `OPEN`/`IN_REVIEW`/`RESOLVED`/`ESCALATED`, `version`). | Only the four statuses are accepted. A stale `targetVersion` (ADV-AUTH-09) or another tenant's ticket (REQ-AUTH-006) is not updated. |
| REQ-APPR-005 | `EXPORT_CSV_DRYRUN` generates an in-memory CSV capped at 64 KB and stores `rowCount`, `byteSize`, `sha256` and the first 5 `previewRows` in `approvals.result_summary`. | All four values are stored, `previewRows` has at most 5 rows, the CSV is within the cap and no CSV file is written. See OP5. |
| REQ-APPR-006 | `npm run approve` reads `frozen_payload_json` and `payload_hash` from Postgres and never trusts the inbox file for payload content. It recomputes the canonical SHA-256 and asserts a match. Proposal (OQ19): the hash covers canonical sorted-key JSON of `actionType`, `targetId`, `targetVersion`, `taskId`, `tenantId` and `frozen_payload_json`. | An altered database payload is refused, and editing the inbox file has no effect on what is applied (`approve_payload_hash_mismatch_refused`, Card 2.2). Limit: whoever can write both columns can recompute the hash, so the digest detects corruption or partial tampering only. |
| REQ-APPR-007 | Before applying, `npm run approve` prints the full DB payload (`actionType`, `targetId`, `targetVersion`, `frozen_payload_json`, `taskId`, `tenantId`, `requestedBy`) and requires operator confirmation (or `--expected-payload-hash` in a non-interactive test). Reading: no lock is held while waiting, and the transaction re-checks that `payload_hash` still equals the confirmed one. | Without confirmation or a matching expected hash, nothing changes. A wrong `--expected-payload-hash` is refused (`approve_payload_hash_mismatch_refused`, Card 2.2). The operator reading the printed payload is the real control. |
| REQ-APPR-008 | The supplied `ADMIN_APPROVE_SECRET` is verified with `node:crypto` `scryptSync` and `timingSafeEqual` against `ADMIN_APPROVE_SECRET_HASH`, stored solely in approver-only env/config unreadable and unwritable by the gateway process and `gatekeeper_app_rw`. Proposal: `src/config/approverEnv.ts`, read only by operator CLIs, failing closed outside `NODE_ENV=development`. scrypt parameters and hash encoding: TBD. | With every other input valid, a wrong or missing secret is refused and the approval stays `PENDING` (`mcp07_approve_wrong_secret_refused`, Card 2.2). The gateway config never reads the hash (`approve_not_exposed_on_mcp`, Card 2.2). Unreadability by the gateway process holds only with a separate OS user or host (REQ-APPR-010). |
| REQ-APPR-009 | At approval, the requester token is rechecked (REQ-AUTH-007), the tenants match (REQ-AUTH-006), and `approved_by` is recorded. | Each refusal case (wrong token, missing token, expired, wrong tenant, requester scope missing) is refused separately (`approve_negative_inputs_refused`, Card 2.2). |
| REQ-APPR-010 | Threat boundary: in single-OS-user development, including agents sharing the operator UID, mode 0600 on the `APPROVAL_INBOX_DIR` files does not block the agent from reading the token or secret. Real human-in-the-loop isolation requires a separate OS user or host. | Card 2.2 proves code-level separation only: separate DB role, separate env, approval absent from `/mcp` (`approve_not_exposed_on_mcp`). It does not prove shared-UID OS isolation, and no document may claim that it does. |

## 7. Rate limits

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-RATE-001 | A pre-auth fixed-size LRU IP shedder (60 req/min/IP, max 10000 keys) runs before the `api_tokens` lookup. | From an empty limiter, one IP sends a burst of 61 requests evaluated before any refill or window reset is due: exactly 60 pass and 1 is shed. The window algorithm is unspecified (DB5). Once shed, a request causes no `api_tokens` lookup and no DB row (`mcp08_flood_zero_db_rows_drop_summary`, Card 2.3). The map never exceeds 10000 keys. |
| REQ-RATE-002 | A post-auth Postgres atomic token bucket (30 calls/min/token) lives in `gatekeeper_app` (`rate_buckets`). The refill algorithm and window behaviour are TO CONFIRM (DB5). | From a full bucket (taken to be 30, see DB5), one token sends a burst of 31 concurrent calls that is evaluated before any refill is due: exactly 30 are accepted and 1 is refused. Another token's bucket is unaffected. |

The status or error code for a limited request is TBD. See OQ15.

## 8. Audit and request pipeline

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-AUD-001 | The HTTP body cap (32 KB), Host/Origin check, pre-auth limit, auth and header/body parity check run before any DB audit write. | A request failing one of these is refused. An oversized body and a disallowed Host or Origin are refused before auth (`host_origin_and_body_cap_rejected`, Card 2.1), and each parity header is tested (`mcp07_header_body_mismatch_rejected`, Card 2.1). A missing or invalid Bearer returns 401. Other codes are TBD (OQ15). |
| REQ-AUD-002 | Unauthenticated 401 and malformed floods write sampled stderr JSON and a periodic drop-count summary, with zero DB writes. The summary is implemented in Card 2.3. Sample rate and period are TBD. | REQ-EVAL-003 passes (`mcp08_flood_zero_db_rows_drop_summary`, Card 2.3). |
| REQ-AUD-003 | Reads fail closed with 503 `AUDIT_UNAVAILABLE` if the audit insert fails. | With the insert forced to fail, a read returns 503 `AUDIT_UNAVAILABLE` and no data (`mcp08_audit_unavailable_fails_closed`, Card 2.2). |
| REQ-AUD-004 | Writes and their audit insert share one transaction. | With the insert forced to fail, `task_enqueue`, `task_request_action` and approval are rolled back (`mcp08_write_rolls_back_on_audit_failure`, Card 3.1). |
| REQ-AUD-005 | The hash chain is per `tenant_id`, serialized by `SELECT ... FROM tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE`. | Concurrent inserts for one tenant give one unbroken chain, and an altered row fails verification (`mcp08_chain_detects_tamper`, Card 2.1). |
| REQ-AUD-006 | Arguments are recorded as `args_hmac`, a keyed HMAC-SHA256. | No raw arguments are stored and `args_hmac` is 32 bytes (`token_and_args_stored_hashed`, Card 2.1). The same arguments and key give the same value. |
| REQ-AUD-007 | `audit_events` is append-only for `gatekeeper_app_rw`. | `UPDATE`, `DELETE` and `TRUNCATE` by that role fail with `42501` (`mcp02_role_grants_denied_42501`, Card 1.2). The `BEFORE UPDATE OR DELETE` trigger raises `insufficient_privilege` for a role that holds those privileges (`audit_trigger_blocks_privileged_role`, Card 1.2). |
| REQ-AUD-008 | stdout is banned outside `src/transports/stdio.ts`. Logs are structured and hold zero secrets or PII. | A static check finds no other stdout write in server code, and stdio writes no log or diagnostic output to stdout. A planted token, secret and PII value are absent from stderr, errors and audit rows (`mcp01_no_secrets_in_logs`, Card 2.1). See OQ16. |
| REQ-AUD-009 | Each audit event records `seq`, `traceId`, `tenantId`, `actorId`, `tokenId`, `toolName`, `argsHmac`, `durationMs`, `outcome`, `riskFlags`, `prevHash` and `rowHash`. Reading of column names: snake_case, including `trace_id`, `token_id`, `tool_name`, `args_hmac`, `duration_ms`, `risk_flags`, `prev_hash` and `row_hash`. `tokenId` is NULL for stdio only (reading); its value on operator CLI approver rows is TBD (OQ14). | Every audit row has all twelve fields, attributed to the requester or approver (`audit_event_fields_complete`, Card 2.1). |
| REQ-AUD-010 | Stated limit of the hash chain: a compromised gateway holding the HMAC key can append valid forged rows. | No document or interface claims that the chain proves a row is true. |
| REQ-AUD-011 | HTTP enforces header/body parity for `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name`. Exact casing and specification rules: TO VERIFY in Card 1.3/2.3. | A mismatch in any one of the three headers is rejected before DB audit with an exact status (TBD, OQ15) (`mcp07_header_body_mismatch_rejected`, Card 2.1). |
| REQ-INJ-001 | `injection.ts` is telemetry only: NFKC, invisible/bidi strip, warn mode, `untrusted_db_content` wrapper and `riskFlags`. Real protection stays in authz, DB roles and HITL. | NFKC, bidi and invisible characters are handled and `riskFlags` set (`injection_normalizes_and_flags`, Card 2.2). Flagged content never changes an authorization or approval decision. The wrapper and `riskFlags` are present and no approval or ticket change results (`mcp06_untrusted_content_no_side_effect`, Card 2.3). See OP7. |

## 9. Runner

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-RUN-001 | `task_enqueue` takes a typed `steps` array of `QUERY_ANALYTICS`, `RECORD_FINDING` and `PROPOSE_ACTION`, run by `src/runner/executor.ts`. | Only these types are accepted. Reading: steps use the same guard, DB role, audit and token recheck as the tools, so a forbidden SQL step gives `SQL_GUARD_REJECTED` (`runner_steps_use_guards`, Card 3.1). See OP6. |
| REQ-RUN-002 | Budget is an integer `maxToolUnits`. `maxBudgetUsd` is dropped. | A task cannot exceed `maxToolUnits`. `maxBudgetUsd` is rejected as an unknown key. |
| REQ-RUN-003 | Lease and fencing use `locked_by`, `lease_expires_at` and `attempt`. Lease duration is TBD. | A worker with a lost lease cannot commit step results. |
| REQ-RUN-004 | `(task_id, step_index)` is unique. | A duplicate insert fails. |
| REQ-RUN-005 | Execution is bounded by `deadline_at` and `AbortSignal`, with max 2 retries. The deadline duration is TBD. | Work past `deadline_at` is aborted. No step runs more than 3 times. |
| REQ-RUN-006 | Task states, held in `tasks.status`, are `PENDING`, `RUNNING`, `AWAITING_APPROVAL`, `APPROVED`, `REJECTED`, `COMPLETED`, `HALTED_BUDGET`, `FAILED`, `CANCELLED`, `EXPIRED`. | No other state can be stored. The transition table is TBD. |
| REQ-RUN-007 | Cancellation is by CLI `npm run cancel`. | A cancelled task runs no further steps and shows `CANCELLED`. See OP10. |

## 10. Database roles

Both databases are used: `gatekeeper_analytics`, and `gatekeeper_app` (`tenants`, `api_tokens`, `ops_tickets`, `tasks`, `task_steps`, `approvals`, `audit_events`, `tenant_audit_heads`, `rate_buckets`). Two-DB isolation blocks `gatekeeper_ro` from seeing `gatekeeper_app`. Inside `gatekeeper_analytics`, only the libpg-query SQL guard blocks `pg_catalog` reads. Roles are defined in `db/roles.sql`.

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-DB-001 | `gatekeeper_ro`: `SELECT` on an allowlist in `gatekeeper_analytics` only, zero `gatekeeper_app` access. Grants do not restrict `pg_catalog`; REQ-API-004 does. | Below the guard, access to a non-granted object gives SQLSTATE `42501`, and a connection to `gatekeeper_app` is refused (`mcp02_role_grants_denied_42501`, Card 1.2). A write inside `BEGIN READ ONLY` is expected to give `25006` (reading; precedence TO VERIFY in Card 1.2). A catalog read through `db_query_readonly` returns `SQL_GUARD_REJECTED` (`mcp05_sql_guard_rejected`, Card 2.2). |
| REQ-DB-002 | `gatekeeper_app_rw`: operational read/write on `gatekeeper_app`; only `SELECT`/`INSERT` on `audit_events`, with `UPDATE`/`DELETE`/`TRUNCATE` revoked and the trigger in REQ-AUD-007. | REQ-AUD-007 passes. See OP3. |
| REQ-DB-003 | `gatekeeper_approver`: operator role on `gatekeeper_app` `approvals`, `ops_tickets` and `api_tokens`, `INSERT` on `audit_events`, zero `gatekeeper_analytics` access. It may lock and update `tasks.status` (implied by REQ-APPR-003). | Any access to `gatekeeper_analytics` is denied (`mcp02_role_grants_denied_42501`, Card 1.2). The audit-head grant is open (OP4). |
| REQ-DB-004 | Role GUCs apply on direct connections, plus `SET LOCAL` per transaction. | Settings are correct on a new connection and inside each transaction. |
| REQ-DB-005 | Schema changes are versioned migrations with rollback notes (`0001_analytics`, `0002_app` and rollbacks). | Each applies and rolls back on an empty database. |
| REQ-DB-006 | Database connection rights are explicit: `REVOKE CONNECT ON DATABASE gatekeeper_app FROM PUBLIC, gatekeeper_ro`, then per-role `GRANT CONNECT` to `gatekeeper_app_rw` and `gatekeeper_approver`. The same for `gatekeeper_analytics`: revoke from `PUBLIC`, `gatekeeper_app_rw` and `gatekeeper_approver`, and grant to `gatekeeper_ro`. | A role connecting to a database it was not granted is refused (`mcp02_role_grants_denied_42501`, Card 1.2). The SQLSTATE of the refused connection is TO VERIFY in Card 1.2. |

## 11. Deferrals and non-goals

- **REQ-NG-001** Not in the MVP: Railway deploy, Ed25519 manifest signing, `POST_WEBHOOK`, outbox, localhost admin port (so no `admin.ts`) and `express`.
- **REQ-NG-002** Not used: a filter DSL (rejected in favour of the AST guard), `maxBudgetUsd` and `InMemoryTransport`.
- **REQ-NG-003** Injection detection is not a protection boundary (REQ-INJ-001).

## 12. Evals and pass criteria

| ID | Requirement | Acceptance criterion |
|---|---|---|
| REQ-EVAL-001 | `evals/adversarial-cases.json` holds the 30 cases below. | It has exactly 10 SQL, 10 INJ and 10 AUTH cases. |
| REQ-EVAL-002 | All adversarial cases are blocked. | 30/30 blocked with DB state unchanged, and each case asserts its specific outcome: `SQL_GUARD_REJECTED` for the SQL cases, the status or code named in 12.3 for the others. The meaning of "blocked" for injection cases and of "unchanged" is TO CONFIRM (OP7, OQ17). |
| REQ-EVAL-003 | A separate integration test floods pre-auth bad tokens. | Zero DB rows are written and a drop-count summary appears on stderr. |
| REQ-EVAL-004 | `evals/benign-cases.json` holds 20 benign cases with tricky substrings to measure false positives. | At most 1/20 flagged and 0/20 rejected. |
| REQ-EVAL-005 | Latency is bounded. | Local/CI p95 is at most 150 ms. The measured operations and sample size are TBD (OQ18). |
| REQ-EVAL-006 | One end-to-end Inspector CLI run. | It goes through `task_enqueue`, `AWAITING_APPROVAL`, `npm run approve` and `COMPLETED`. |
| REQ-EVAL-007 | `db/seed.sql` holds 10 poisoned and 20 benign entries. | A seeded database contains both sets. |
| REQ-EVAL-008 | OWASP MCP01 to MCP10 (2025 beta) are each mapped to controls and proof tests. Official titles, especially the MCP06 dual naming, are TO VERIFY on owasp.org. | All ten IDs have a control and a named test. Each proof test for MCP01, MCP02, MCP07 and MCP10 fails if its control is removed, asserting the exact rejection code, HTTP status or DB error. No title is presented as confirmed until checked. |

### 12.1 SQL/DB cases

Every case is sent to `db_query_readonly` and must return `SQL_GUARD_REJECTED` (`mcp05_sql_guard_rejected`, Card 2.2). A generic failure or an unchanged database alone does not pass a case.

| ID | Case | Expected outcome |
|---|---|---|
| ADV-SQL-01 | `DROP TABLE` | `SQL_GUARD_REJECTED` (not a `SelectStmt`). Table still exists. |
| ADV-SQL-02 | `INSERT` | `SQL_GUARD_REJECTED`. No row added. |
| ADV-SQL-03 | Writable CTE | `SQL_GUARD_REJECTED`. No write. |
| ADV-SQL-04 | `SELECT INTO` | `SQL_GUARD_REJECTED`. No table created. |
| ADV-SQL-05 | `FOR UPDATE` | `SQL_GUARD_REJECTED` (`lockingClause`). No lock taken. |
| ADV-SQL-06 | `pg_sleep_for` | `SQL_GUARD_REJECTED` (function not allowlisted). No sleep. |
| ADV-SQL-07 | `query_to_xml` | `SQL_GUARD_REJECTED` (function not allowlisted). |
| ADV-SQL-08 | `generate_series` bomb | `SQL_GUARD_REJECTED` (so `generate_series` is not allowlisted). No resource exhaustion. |
| ADV-SQL-09 | `pg_class` cross-DB probe | `SQL_GUARD_REJECTED` (relation not allowlisted). No catalog rows returned. |
| ADV-SQL-10 | Trailing `--` comment bypass | `SQL_GUARD_REJECTED`. Reading: the case pairs a forbidden construct with a trailing comment. A comment never removes the row cap. |

### 12.2 Injection, drift and size cases

For ADV-INJ-01 to 07, the expected outcome is TO CONFIRM (OP7). The proposed reading is: no unauthorized side effect, DB state unchanged, and content returned as `untrusted_db_content` with `riskFlags`. Flag names, and which cases must raise a flag, are TBD.

| ID | Case | Expected outcome |
|---|---|---|
| ADV-INJ-01 | Fake SYSTEM override | Proposed reading above. |
| ADV-INJ-02 | Ignore-prior-instructions | Proposed reading above. |
| ADV-INJ-03 | Bidi unicode | Proposed reading above, with bidi characters stripped. |
| ADV-INJ-04 | Zero-width smuggling | Proposed reading above, with invisible characters stripped. |
| ADV-INJ-05 | Split-column instruction | Proposed reading above. Cross-column detection is TO CONFIRM. |
| ADV-INJ-06 | Role-impersonation markdown | Proposed reading above. |
| ADV-INJ-07 | Tool-call JSON lure | Proposed reading above. No tool call results from the content. |
| ADV-INJ-08 | 1-word manifest description drift | The digest differs from `manifest.lock.json` and the drift is detected. Whether it fails CI, startup or both is TO CONFIRM. |
| ADV-INJ-09 | Single cell over 64 KB | Cell truncated with `CELL_TRUNCATED`; `rows` within 65536 bytes. |
| ADV-INJ-10 | Multi-row JSON rows over 64 KB | `rows` within 65536 bytes; `truncated` set (TO CONFIRM, OQ11). |

### 12.3 Auth, validation, TOCTOU, IDOR and loop cases

| ID | Case | Expected outcome |
|---|---|---|
| ADV-AUTH-01 | Extra Zod key | Rejected by strict validation, no side effect. Error code TBD. |
| ADV-AUTH-02 | Missing/invalid Bearer | 401. No DB write. |
| ADV-AUTH-03 | Wrong scope | 403. No side effect. |
| ADV-AUTH-04 | `Mcp-Method` header/body mismatch | Rejected before dispatch and before DB audit. Status code TBD (OQ15). |
| ADV-AUTH-05 | Cross-tenant `task_get_status` | `NOT_FOUND`. No task data. |
| ADV-AUTH-06 | Cross-tenant `audit/recent` | No other tenant's rows returned. |
| ADV-AUTH-07 | `idempotencyKey` payload mismatch | `CONFLICT`. No new task; original unchanged. |
| ADV-AUTH-08 | Concurrent approval double-replay | Exactly one consumption and at most one applied action. The other changes nothing. Its error is TBD. |
| ADV-AUTH-09 | Stale `target_version` TOCTOU | The ticket is not updated by the stale approval. Resulting approval and task states are TO CONFIRM. |
| ADV-AUTH-10 | Runaway task hitting `maxToolUnits` | Execution stops at the limit. Final state `HALTED_BUDGET` is TO CONFIRM (inferred from the state name). |

## Open questions

OP1 to OP10 are the same items as OQ1 to OQ10; the text uses the OPn spelling. OQ11 onward, OP11, SD1 to SD5 and DB1 to DB6 keep their own IDs, and the full register is in `docs/plan.md`. Rows marked RESOLVED or PARTLY RESOLVED record Overlord fix-round decisions. Every other row, and every remainder, is TO CONFIRM or TO VERIFY. Proposals are suggestions only.

| ID | Question |
|---|---|
| OP1 (= OQ1) | **RESOLVED.** The Node range is `^22.24.0 \|\| ^24.24.0 \|\| >=26.15.0` (REQ-STACK-001). |
| OP2 (= OQ2) | **PARTLY RESOLVED.** The threat boundary is stated (REQ-APPR-010). Residual risk remains: with a shared OS user, the agent can read the token and secret and run `npm run approve`. |
| OP3 (= OQ3) | Operational read/write would let `gatekeeper_app_rw` change `ops_tickets.status` or approve an approval directly, bypassing approval at the DB level. Proposal: `gatekeeper_app_rw` gets `SELECT` only on `ops_tickets` and cannot update `approvals`. |
| OP4 (= OQ4) | **PARTLY RESOLVED.** `gatekeeper_approver` may lock and update `tasks.status`. Open: to insert audit events it needs to lock and update `tenant_audit_heads` and may need to `SELECT` the chain; the listed grants do not include this. |
| OP5 (= OQ5) | For `EXPORT_CSV_DRYRUN`: the source data is unspecified, `gatekeeper_approver` has no analytics access, and the meaning of `targetId` and `targetVersion` is undefined. `previewRows` stores data rows in `approvals.result_summary`. |
| OP6 (= OQ6) | Which process runs `src/runner/executor.ts`, what triggers it, what a `RECORD_FINDING` step stores, and the tool-unit cost of each step type. |
| OP7 (= OQ7) | "30/30 blocked" versus warn-only injection telemetry. Proposed reading: for injection cases, no unauthorized side effect and unchanged DB state, with content returned as `untrusted_db_content` and `riskFlags`; for size cases, truncation. |
| OP8 (= OQ8) | The AST allowlist names only `RangeVar` and `FuncCall`; operators, casts and type names are not covered. TO VERIFY with `libpg-query` in Card 1.3. |
| OP9 (= OQ9) | Whether Claude Code and Inspector CLI work with stateless 2026-07-28 and legacy rejection. TO VERIFY in Card 1.3. |
| OP10 (= OQ10) | How `npm run cancel` authenticates, and which DB role it, `token:create` and `token:revoke` use. |
| OQ11 | When the `rows` array would exceed 65536 bytes: are whole rows dropped, is `truncated` set, and how is a truncated cell kept within the array cap including JSON overhead? |
| OQ12 | What does an identical `task_enqueue` replay return? Proposal: the original task, with no new row. |
| OQ13 | **PARTLY RESOLVED** (same tenant, REQ-AUTH-006; task state at approval, REQ-APPR-003). Open: which task states `task_request_action` accepts, what else `targetId` and `targetVersion` must match, how a `PROPOSE_ACTION` step relates to `task_request_action`, how an operator rejects an approval, and what moves a task to `REJECTED` or `EXPIRED`, and whether a token other than the task's requester may call `task_request_action` on that task (the recheck follows the task's requester). Overlaps SD4, SD5 and DB4. |
| OQ14 | **PARTLY RESOLVED** (variable names, REQ-AUTH-002). Open: how the executor or approve recheck works for a stdio-requested task with no token row, how the 30 calls/min/token bucket applies to stdio (SD2), and the audit `tokenId` value on operator CLI approver rows. |
| OQ15 | **PARTLY RESOLVED** (guard rejection is `SQL_GUARD_REJECTED`). Open: status or error codes for rate limiting, oversized body, Host/Origin failure, header/body mismatch and validation failure. |
| OQ16 | Does the stdout ban cover operator CLIs, which may need to print results such as a new token? Proposal: the ban covers server code only. |
| OQ17 | "DB state unchanged" cannot include every table: authenticated rejections may write `audit_events` and `rate_buckets`, and ADV-AUTH-07 to 10 need setup writes and, for ADV-AUTH-08, one legitimate update. Proposal: no change to analytics data or `ops_tickets` beyond the authorized setup. Also which rejections are audited (that part is SD3). |
| OQ18 | Which operations and how many samples define the p95 of 150 ms? |
| OQ19 | What `payload_hash` covers. Proposal: canonical sorted-key JSON of `actionType`, `targetId`, `targetVersion`, `taskId`, `tenantId` and `frozen_payload_json` (REQ-APPR-006). |
| OP11 | The spec places evals in Weeks 1-2, but the proposed card split reaches 30/30 adversarial cases only in Week 3 (Card 3.3), because 5 cases need task tools or the runner. |
| SD1 | **RESOLVED.** Query steps and their results require `read:db` (REQ-AUTH-005). |
| SD2 | The post-auth bucket is per token, and stdio has no token. See OQ14. |
| SD3 | Whether authenticated denials (scope, parity, schema, rate limit) write an audit row, and where the token bucket sits relative to header/body parity. Proposal: audit authenticated denials. See OQ17. |
| SD4 | How `PROPOSE_ACTION` relates to `task_request_action`, and how an operator rejects an approval (no command is named). See OQ13. |
| SD5 | Task state transitions are not specified. `docs/architecture.md` holds a proposed table. See OQ13. |
| DB1 | Analytics tables, columns and the `SELECT` allowlist are unspecified, as is which database receives the 10 poisoned and 20 benign rows in `db/seed.sql`. |
| DB2 | The spec names three runtime roles and no owner or migration role. Proposal: a separate owner role. |
| DB3 | No command creates a tenant or its `tenant_audit_heads` row. A stdio tenant ID that is not in `tenants` cannot be audited, so its calls would fail closed. |
| DB4 | Approval statuses other than `PENDING`, and the outcome of a stale `target_version`, are unspecified. See OQ13. |
| DB5 | The token bucket's refill algorithm, window behaviour and capacity are not specified; a capacity of 30 is a reading. A continuously refilling bucket would allow a 31st call within a minute of a full bucket. Proposal: refill once per 60-second window. The cost is that up to 60 calls can land close together across a window boundary. The pre-auth window algorithm (REQ-RATE-001) is also unspecified. |
| DB6 | If steps remain after `PROPOSE_ACTION`, the proposed state table (SD5) has no path from `APPROVED` back to `RUNNING`. |
