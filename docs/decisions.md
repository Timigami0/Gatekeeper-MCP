# Decisions

Architecture decision records for gatekeeper-mcp v2. The decisions come from the Overlord's patched v2 spec, amended by the Overlord's round 1 and Round 3 fix-round decisions. No application code exists yet, so every consequence below is expected behaviour, not an observed result, and every named test is planned.

Alternatives marked "(alternative added by the docs writer)" are not named by the Overlord. They are recorded for context and are not Overlord statements. Statements marked "reading" or "proposal" are not Overlord decisions.

Related: [requirements.md](requirements.md), [architecture.md](architecture.md), [feature-map.md](feature-map.md).

## ADR-001: Dual databases

**Status:** Accepted (Overlord patched v2 spec, amended in the round 1 and Round 3 fix rounds).

**Context:** Callers may run read-only SQL against analytics data. Operational data (identity, tickets, tasks, approvals, audit) must stay out of reach of that SQL.

**Decision:**

- Use two databases: `gatekeeper_analytics` and `gatekeeper_app`. `gatekeeper_app` holds `tenants`, `api_tokens`, `ops_tickets`, `tasks`, `task_steps`, `approvals`, `audit_events`, `tenant_audit_heads`, and `rate_buckets`.
- Two-database isolation blocks `gatekeeper_ro` from seeing `gatekeeper_app`. Inside `gatekeeper_analytics`, only the libpg-query SQL guard (ADR-002) blocks `pg_catalog` reads. Database grants do not.
- There are four database roles: `gatekeeper_ro`, `gatekeeper_app_rw`, `gatekeeper_approver`, and `gatekeeper_token_admin`. Their grants are in [requirements.md](requirements.md), section 10.
- `gatekeeper_analytics` is shared across tenants for the MVP: any valid `read:db` token sees all allowlisted analytics rows. Per-tenant analytics isolation is post-MVP (a resolution under DB1).
- Connection rights to `gatekeeper_app` and `gatekeeper_analytics` are explicit. Reading: the SQL below. It is planned and not yet executed (TO VERIFY in Card 1.2).

```sql
REVOKE CONNECT ON DATABASE gatekeeper_app FROM PUBLIC, gatekeeper_ro;
GRANT CONNECT ON DATABASE gatekeeper_app TO gatekeeper_app_rw;
GRANT CONNECT ON DATABASE gatekeeper_app TO gatekeeper_approver;
GRANT CONNECT ON DATABASE gatekeeper_app TO gatekeeper_token_admin;

REVOKE CONNECT ON DATABASE gatekeeper_analytics FROM PUBLIC, gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;
GRANT CONNECT ON DATABASE gatekeeper_analytics TO gatekeeper_ro;
```

These statements cover only `gatekeeper_app` and `gatekeeper_analytics`. The cluster has other databases, such as the default one, that they do not cover.

**Rejected alternatives:**

- One database with separate schemas and grants (alternative added by the docs writer). Analytics and app objects would share one catalog, so app tables could be enumerated through `pg_catalog`.

**Consequences:**

- The gateway keeps separate connection pools and roles for each database.
- No single transaction spans both databases. An analytics read and its audit insert are two separate operations, so the read path must withhold the result when the audit insert fails (ADR-006).
- Migrations are versioned per database (`0001_analytics`, `0002_app`), each with a rollback.
- Cluster-wide catalogs, such as database and role names, stay visible to SQL that gets past the guard.
- A `read:db` token of one tenant reads the same analytics rows as a `read:db` token of any other tenant.
- `mcp02_role_grants_denied_42501` (Card 1.2) is the planned proof for denial across the four roles and for refused `CONNECT` to `gatekeeper_app` or `gatekeeper_analytics`.

## ADR-002: libpg-query WASM AST guard

**Status:** Accepted, amended in the Round 3 fix round (`reg*` casts). PG 16/17 compatibility and version pinning of libpg-query are TO VERIFY in Card 1.3.

**Context:** `db_query_readonly` accepts SQL text. String matching cannot reliably tell a read from a write or a resource-exhaustion query.

**Decision:** Parse SQL with libpg-query WASM and accept only a single pure `SelectStmt` with:

- allowlisted `RangeVar` and `FuncCall` nodes;
- no writing CTEs, no `SELECT INTO`, and no `lockingClause`;
- no `::regclass`, `::regrole`, or any other `reg*` cast (under OP8);
- `$1..$N` parameter parity;
- a subquery `LIMIT` of cap+1.

A rejection by the guard returns the code `SQL_GUARD_REJECTED`. The guard is the only block on catalog reads inside `gatekeeper_analytics` (ADR-001).

**Rejected alternatives:**

- A filter DSL in place of SQL.

**Consequences:**

- The guard depends on the parser matching the server's PostgreSQL grammar, which is why the pin is verified in Card 1.3.
- For writes and ungranted objects, the `gatekeeper_ro` role, `BEGIN READ ONLY`, and timeouts apply independently. For catalog reads there is no second layer, so a guard gap exposes the analytics catalog and the cluster-wide catalogs.
- A test that only checks "failed" or "database unchanged" can stay green without the guard. Guard cases sent through `db_query_readonly` assert `SQL_GUARD_REJECTED` (`mcp05_sql_guard_rejected`, Card 2.2).
- Reading: called below the guard, a write inside `BEGIN READ ONLY` is expected to give SQLSTATE `25006` and a non-granted object `42501`. Exact precedence is TO VERIFY in Card 1.2 by a real run.
- Legitimate queries that use a function or relation outside the allowlist are rejected.
- `reg*` casts are rejected, including the `CAST(... AS regclass)`, `regclass '...'`, schema-qualified, and array forms (`mcp05_reg_casts_rejected`, Card 2.2). Coverage of operators, other casts, and type names is TO VERIFY (OP8).
- An allowlisted query ending in a `--` comment is still accepted and row-capped (`sql_guard_allows_benign_trailing_comment`, Card 2.2).

## ADR-003: Unified identity and CLI token lifecycle

**Status:** Accepted (Overlord patched v2 spec, amended in the round 1 and Round 3 fix rounds).

**Context:** Every call needs an actor, a tenant, and scopes on both transports. Tokens need creation, expiry, and revocation, and work that runs after the request must still respect them.

**Decision:**

- HTTP derives `actorId`, `tenantId`, and `scopes` from hashed `api_tokens`.
- stdio reads `GATEKEEPER_STDIO_TENANT_ID`, `GATEKEEPER_STDIO_ACTOR_ID`, and `GATEKEEPER_STDIO_SCOPES`. This is an explicitly trusted local operator boundary.
- Operator CLIs `npm run token:create` and `npm run token:revoke` manage creation, expiry, and revocation. They belong to a separate operator database role, `gatekeeper_token_admin`.
- Reading of that role's grants: `CONNECT` on `gatekeeper_app` only; `USAGE` on the schema; `SELECT` on `tenants` and `api_tokens`; `INSERT` on `api_tokens`; `UPDATE (revoked_at)` on `api_tokens`; nothing else. Stated limit: a column `UPDATE` grant also lets this operator role clear `revoked_at`.
- `gatekeeper_approver` has no `INSERT` on `api_tokens` and cannot change `revoked_at`; it only looks tokens up for rechecks. Reading: its only privilege on `api_tokens` is `SELECT`.
- Proposal: the token-admin database credentials live in operator-only config, in the proposed `src/config/approverEnv.ts` under separate variables. Token CLIs read only theirs, and `src/config/env.ts` never loads them. Card 2.1 therefore creates that file.
- Requesting `EXPORT_CSV_DRYRUN` and reading `approvals.result_summary` require `read:db` in addition to `write:task` or `read:task`, rechecked at approval. Reading: `task_request_action` with `EXPORT_CSV_DRYRUN` and no `read:db` returns 403 and creates no approval (`mcp02_export_csv_requires_read_db_403`, Card 2.2), and `task_get_status` without `read:db` succeeds with `result_summary` redacted (`mcp02_export_summary_redacted_without_read_db`, Card 3.1). Reading (fail closed): a `PROPOSE_ACTION` step that requests an export needs `read:db` too.
- `src/runner/executor.ts` and `npm run approve` recheck `api_tokens` (not revoked, not expired, required scopes present) before executing each step (ADR-007).
- SD1: `task_enqueue` containing any `QUERY_ANALYTICS` step, and `task_get_status` returning query step results, require `read:db` in addition to `write:task` or `read:task` respectively (else 403 / redact query results). Reading of that split: enqueue without `read:db` returns 403 and creates no task; `task_get_status` with `read:task` and without `read:db` succeeds with query step results redacted. Proof: `mcp02_enqueue_query_requires_read_db_403` (Card 3.1).

**Rejected alternatives:**

- Taking tenant or actor from tool arguments or unauthenticated headers (alternative added by the docs writer). A caller, or injected content steering it, could act for another tenant.
- Requiring a database-backed token on stdio as well (alternative added by the docs writer). stdio is launched by a local operator who already controls the process environment.
- Letting `write:task` or `read:task` alone reach analytics data through the runner (the gap SD1 closes).

**Consequences:**

- Downstream policy consumes one principal shape regardless of transport.
- Anyone who controls the stdio process environment chooses its tenant, actor, and scopes.
- Token values are stored only as hashes.
- `gatekeeper_token_admin` has no audit grant, so as specified `token:create` and `token:revoke` leave no audit row. Whether they should is part of OP10.
- stdio has no token row. Reading: the requester token ID and the audit `tokenId` are NULL for stdio only. How a later executor or approve recheck works for a stdio-requested task is TO CONFIRM (OQ14). The recheck is never silently skipped. Proposal until OQ14 is decided: approval of a stdio-requested task fails closed with `APPROVAL_REQUESTER_INVALID`.

## ADR-004: Single admin CLI approval and real action targets

**Status:** Accepted (Overlord patched v2 spec, amended in the round 1 and Round 3 fix rounds).

**Context:** Proposed updates need a human decision that the requesting agent cannot make through the MCP surface. The operator must approve exactly what gets applied, only while the task is still waiting for it, and the actions need concrete targets.

**Decision:**

Targets and request:

- Cut `POST_WEBHOOK`, the outbox, and the admin HTTP port.
- `UPDATE_STATUS` targets `ops_tickets` (`id`, `tenant_id`, `status` ENUM `OPEN`/`IN_REVIEW`/`RESOLVED`/`ESCALATED`, `version`).
- `EXPORT_CSV_DRYRUN` generates an in-memory CSV capped at 64 KB and records `rowCount`, `byteSize`, `sha256`, and the first 5 `previewRows` in `approvals.result_summary`.
- `task_request_action` writes a one-time token and a frozen diff to `APPROVAL_INBOX_DIR` (mode 0600, outside the agent workspace) and returns only `approvalId`. The token is single-use and comes from `crypto.randomBytes(32)`. The database keeps its hash. Reading: the inbox file is written only after the approval row has committed.
- `task_request_action` locks the task row and refuses a terminal task (ADR-007). `EXPORT_CSV_DRYRUN` also requires `read:db` (ADR-003).

Approval (`npm run approve`, using the dedicated `gatekeeper_approver` database role):

- **Secret.** The supplied `ADMIN_APPROVE_SECRET` is verified with `node:crypto` `scryptSync` and `timingSafeEqual` against `ADMIN_APPROVE_SECRET_HASH`. That hash is stored solely in approver-only env/config that the gateway process and `gatekeeper_app_rw` cannot read or write. scrypt parameters and hash encoding are TBD.
- **Payload.** The command reads `frozen_payload_json` and `payload_hash` from Postgres and never trusts the inbox file for payload content. It recomputes the canonical SHA-256, asserts that it matches, prints the full database payload (`actionType`, `targetId`, `targetVersion`, `frozen_payload_json`, `taskId`, `tenantId`, `requestedBy`) with bidi, zero-width, and control characters escaped (`approve_prints_escaped_payload`, Card 2.2), and requires operator confirmation. `--expected-payload-hash` replaces confirmation strictly in non-interactive tests (`approve_expected_hash_flag_test_only`, Card 2.2).
- **Hash recompute in the transaction (mandatory).** Inside the approval transaction, the canonical SHA-256 of `frozen_payload_json` is recomputed from the locked `approvals` row, over the same hash input that produced `payload_hash`, and compared with the stored `payload_hash` and with the confirmed hash (including the test-only `--expected-payload-hash`). A mismatch is `APPROVAL_PAYLOAD_HASH_MISMATCH` and rolls back the whole transaction (`approve_post_confirmation_tamper_refused`, Card 2.2).
- **State lock.** A single database transaction locks `tasks` (`FOR UPDATE`), `approvals`, and, for `UPDATE_STATUS`, the `ops_tickets` row (`FOR UPDATE`), and requires `tasks.status = AWAITING_APPROVAL`, `approvals.status = PENDING`, `consumed_at IS NULL`, and `expires_at > now()`.
- **Tenant match.** `ops_tickets.tenant_id` = `tasks.tenant_id` = `approvals.tenant_id` is required before the approval is consumed or the task advances. A mismatch is `APPROVAL_TENANT_MISMATCH` and rolls back everything (`approve_foreign_tenant_ticket_refused`, Card 2.2). This is separate from the stale `target_version` case (DB4).
- **Checks.** The token hash is checked against `approvals.token_hash`. The requester token is rechecked (ADR-007). `approvals.approved_by` records the approver; the source of that value is TO CONFIRM (OQ20).
- **Refusal codes.** Exactly ten: `APPROVAL_SECRET_INVALID`, `APPROVAL_TOKEN_INVALID`, `APPROVAL_EXPIRED`, `APPROVAL_ALREADY_CONSUMED`, `APPROVAL_TASK_NOT_AWAITING`, `APPROVAL_PAYLOAD_HASH_MISMATCH`, `APPROVAL_TENANT_MISMATCH`, `APPROVAL_TARGET_VERSION_STALE`, `APPROVAL_REQUESTER_INVALID`, `APPROVAL_SCOPE_MISSING`. Their precedence order is in [requirements.md](requirements.md), REQ-APPR-011. The final wire mapping is open (OQ15).

Reading of the order (not an Overlord statement):

- Inputs are the `approvalId`, the one-time token, and the secret.
- Before the transaction: (1) verify the secret, else `APPROVAL_SECRET_INVALID`; (2) read the approval, where an unknown `approvalId` gives `APPROVAL_TOKEN_INVALID`; (3) recompute the hash and compare it with the stored `payload_hash` and, in a test, the expected hash, refusing a mismatch before any confirmation prompt; (4) print the escaped payload and get confirmation. No lock is held while waiting for a human.
- In the transaction: lock `tasks`, then `approvals`, then (for `UPDATE_STATUS`) `ops_tickets` by id with no tenant predicate, all `FOR UPDATE`; read the requester `api_tokens` row; evaluate the refusals in the fixed order, first failure wins; then consume the approval, change the ticket, set the task status, insert the audit row, and commit. Any refusal rolls back everything.
- The token hash is checked at one site only, inside the transaction.
- The authoritative task-status check is the one made after locking the `tasks` row. The final `UPDATE tasks` statement in the approval SQL carries no status predicate, so it cannot mask removal of that check. The consume and ticket updates may keep their predicates (such as `version = target_version`) as backstops; a zero-row result there is an internal error, not one of the ten codes.
- A missing ticket, a `targetId` that is not a ticket id, and another tenant's ticket are all `APPROVAL_TENANT_MISMATCH`.
- A stale `target_version` is `APPROVAL_TARGET_VERSION_STALE` and is rolled back like any refusal: the approval stays `PENDING`, the task stays `AWAITING_APPROVAL`, and the ticket is unchanged. Whether it is later marked rejected or expired stays DB4.
- The scopes rechecked are `write:task`, plus `read:db` for `EXPORT_CSV_DRYRUN`.
- Proposal until OQ14 is decided: a stdio-requested task has no token row and fails closed with `APPROVAL_REQUESTER_INVALID`.
- Stated limit: the requester row is read without a lock (the approver role has no write privilege on `api_tokens`), so a revocation that commits after that read, during the same transaction, is not seen.
- `src/cli/approve.ts` keeps the confirmation step separable from the transaction step (an injected confirm callback), so a test can change the row between them. This is a function seam, not a CLI option.
- `--expected-payload-hash` is accepted only when `NODE_ENV=test` and stdin is not a TTY; otherwise the command refuses before any database read (error code TBD, OQ15). Without the flag and without a TTY, nothing is applied. The Card 4.1 demo runs under `NODE_ENV=test`.
- A refused approval leaves no audit row, because the transaction rolls back. Whether refusals are audited is part of SD3.
- `npm run cancel` also locks the `tasks` row first, so cancel and approve cannot interleave.

Reading (hash input): canonical sorted-key JSON of `actionType`, `targetId`, `targetVersion`, `taskId`, `tenantId`, and `frozen_payload_json`. Coverage beyond `frozen_payload_json` stays TO CONFIRM (OQ19). Independently of OQ19, the transaction also requires the locked row's `task_id`, `action_type`, `target_id`, and `target_version`, and the locked task's `requested_by_actor_id`, to equal the values shown at confirmation (else `APPROVAL_PAYLOAD_HASH_MISMATCH`). The action applied is taken from the locked, verified row.

**Threat boundary:** in single-OS-user development, including agents sharing the operator UID, mode 0600 on the `APPROVAL_INBOX_DIR` files does not block the agent from reading the token or the secret, and approver-only config is not isolated either. Approval is not isolated when the agent and the operator share an OS user. Real human-in-the-loop isolation requires a separate OS user or host. Card 2.2 proves code-level separation only (separate database role, separate env, approval absent from `/mcp`), not shared-UID OS isolation (`approve_not_exposed_on_mcp`).

**Rejected alternatives:**

- `POST_WEBHOOK` actions delivered through an outbox.
- A localhost admin HTTP port for approvals.
- Taking the payload to be approved from the inbox file.
- Consuming an approval without checking and locking the task state. A cancelled, failed, or completed task could still change a ticket.

**Consequences:**

- There is one approval path, and it is not exposed as an MCP tool.
- A second or concurrent approval of the same request gets `APPROVAL_ALREADY_CONSUMED` and changes nothing.
- A cancelled, failed, or completed task cannot be approved (`APPROVAL_TASK_NOT_AWAITING`), and `ops_tickets` stays unchanged (`approve_requires_awaiting_approval`).
- **Limit of the hash check:** the in-transaction check refuses a payload or `payload_hash` that changed after `npm run approve` read them for display, even if both were rewritten to match, but it cannot detect a payload and hash rewritten together before that read (for example by a compromised gateway that can write both), so the operator reading the printed payload is the only control against that. Whether `gatekeeper_app_rw` may update `approvals` at all is OP3.
- The data source, target semantics, and generation time of `EXPORT_CSV_DRYRUN` are unspecified (OP5).

## ADR-005: Layered rate limiting and stateless MCP

**Status:** Accepted. SDK API names and client compatibility are TO VERIFY in Card 1.3.

**Context:** Unauthenticated floods must not cost database work, authenticated callers need a per-token limit, and the MCP layer should hold no session state.

**Decision:**

- A pre-auth fixed-size LRU IP shedder (60 req/min/IP, max 10000 keys) runs before the `api_tokens` lookup.
- A post-auth PostgreSQL atomic token bucket (30 calls/min/token) lives in `gatekeeper_app`.
- Target stateless 2026-07-28: a fresh server per HTTP request, and stdio rejects legacy handshakes.
- HTTP enforces header/body parity for `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name`. Exact casing and specification rules are TO VERIFY in Card 1.3/2.3.
- Resources set `ttlMs` 0 and `cacheScope` private.

**Rejected alternatives:**

- A single database-backed limiter for all requests (alternative added by the docs writer). Bad-token floods would reach the database.
- Stateful MCP sessions with a shared server instance (alternative added by the docs writer). Session state could leak between principals.

**Consequences:**

- Pre-auth limiter state is per process and is lost on restart.
- The pre-auth window algorithm is unspecified (noted under DB5).
- Clients that rely on legacy handshakes are not supported (OP9).
- The bucket is keyed per token, and stdio has no token (SD2).

## ADR-006: Fail-closed audit and per-tenant hash chain

**Status:** Accepted (Overlord patched v2 spec, amended in the round 1 and Round 3 fix rounds).

**Context:** The product must have no auditable silent failures, and unauthenticated traffic must not be able to fill the audit table.

**Decision:**

- The HTTP body cap (32 KB), Host/Origin check, pre-auth limit, auth, and header/body parity (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`) run before any database audit.
- Unauthenticated 401 and malformed floods log sampled stderr JSON plus a periodic drop-count summary, with zero database writes.
- Reads fail closed (503 `AUDIT_UNAVAILABLE`) if the audit insert fails. Writes share a transaction with their audit insert.
- The hash chain is scoped per `tenant_id` and serialized with `SELECT ... FROM tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE`.
- All N concurrent appends for a tenant succeed (none is dropped) and give N contiguous `seq` values with unbroken `prev_hash` to `row_hash` linkage.
- Each audit event records `seq`, `traceId`, `tenantId`, `actorId`, `tokenId`, `toolName`, `argsHmac`, `durationMs`, `outcome`, `riskFlags`, `prevHash`, and `rowHash`. `argsHmac` is a keyed HMAC-SHA256.
- Every audit row from the executor and from approval is attributed to the requester or approver (ADR-007).
- Logs, errors, and audit rows carry no tokens, secrets, or PII (`mcp01_no_secrets_in_logs`, Card 2.1).
- stdout is banned outside `src/transports/stdio.ts`.

**Limit:** a compromised gateway that holds the HMAC key can append valid forged rows. The chain does not prove that a row is true.

**Rejected alternatives:**

- Best-effort or asynchronous audit that lets the call succeed when the insert fails (alternative added by the docs writer). It allows silent gaps.
- One global hash chain across tenants (alternative added by the docs writer). Every tenant would contend on one lock, and tenant reads of the chain would be coupled.

**Consequences:**

- Audit unavailability makes reads and writes unavailable.
- Audited calls for one tenant are serialized on that tenant's head row.
- Pre-auth rejections are visible only in stderr, and only as samples and counts.
- The chain hash algorithm and the HMAC key source are TBD. The exact fields covered by the chain are TO CONFIRM (OQ21).
- Tamper detection and concurrent appends are proved by `mcp08_chain_detects_tamper` (Card 2.1). Reading: it uses N separate connections whose transactions overlap (N TBD, at least 2). The writer does not retry a sequence conflict, so removing `FOR UPDATE` makes some appends fail.
- Reading: a refused approval leaves no audit row, because its transaction rolls back (SD3).

## ADR-007: Concrete bounded runner

**Status:** Accepted (Overlord patched v2 spec, amended in the round 1 and Round 3 fix rounds).

**Context:** Task execution must be bounded, must not loop without limit, and must not outlive the authority of the caller who asked for it.

**Decision:**

- `task_enqueue` requires a typed `steps` array (`QUERY_ANALYTICS`, `RECORD_FINDING`, `PROPOSE_ACTION`).
- `src/runner/executor.ts` runs the steps with an integer `maxToolUnits` budget.
- Lease and fencing use `locked_by`, `lease_expires_at`, and `attempt`. `(task_id, step_index)` is unique.
- `deadline_at` plus `AbortSignal` bound execution time. At most 2 retries.
- Task states, held in `tasks.status`, are `PENDING`, `RUNNING`, `AWAITING_APPROVAL`, `APPROVED`, `REJECTED`, `COMPLETED`, `HALTED_BUDGET`, `FAILED`, `CANCELLED`, and `EXPIRED`.
- Cancellation is through `npm run cancel`.
- The terminal states are `COMPLETED`, `HALTED_BUDGET`, `FAILED`, `CANCELLED`, and `EXPIRED`. Every task status write (`src/runner/executor.ts`, approve, cancel, and also `task_request_action`) locks the task row (`FOR UPDATE`) and refuses transitions out of a terminal state. The lease and fencing update also requires `status = 'RUNNING'`.
- Reading: `REJECTED` is also treated as terminal, because no transition out of it is defined (SD5).
- Reading of the authoritative check sites: approve checks after locking the `tasks` row inside its transaction (ADR-004). A runner commit locks the task row and requires `status = 'RUNNING'` plus matching `locked_by`, `attempt`, and an unexpired lease. Cancel locks the row and refuses a terminal state (`cancel_refuses_terminal_task`, Card 3.1). `task_request_action` locks the row and refuses a terminal state (`request_action_refuses_terminal_task`, Card 2.2); which other states it accepts stays OQ13, and its refusal code is TBD (OQ15). Claim, `HALTED_BUDGET`, and `FAILED` writes also lock the row and check the current status.
- Reading: `npm run cancel` changes only `status` and leaves the lease columns, so only the status condition stops an in-flight step's commit. This includes a `PROPOSE_ACTION` step: no approval row, no inbox file, and the task stays `CANCELLED` (`cancel_mid_step_stays_cancelled`, Card 3.1, re-run with leases in Card 3.2).
- The path from a runner trigger through `PROPOSE_ACTION`, `AWAITING_APPROVAL`, and `npm run approve` to `COMPLETED` has a named end-to-end test (`runner_propose_approve_complete_e2e`, Card 3.2).
- `tasks` stores `requested_by_token_id`, `requested_by_actor_id`, and `tenant_id`. `approvals` stores `approved_by`.
- `src/runner/executor.ts` and `npm run approve` recheck `api_tokens` (not revoked, not expired, required scopes present) before executing each step, and attribute every audit row accordingly. Proof for mid-task revocation: `runner_token_revoked_mid_task` (Card 3.2).
- Reading: runner steps call the same SQL guard, database role, audit, and token recheck as the tools (`runner_steps_use_guards`, Card 3.1).

**Rejected alternatives:**

- A `maxBudgetUsd` monetary budget (dropped).
- A free-form task executed by an open-ended LLM loop (alternative added by the docs writer). Step count and cost would not be deterministically bounded.
- Checking authority only at enqueue time. A revoked or expired token would keep acting through queued steps.

**Consequences:**

- Work must be expressed as one of the three step types.
- Budget checks are integer comparisons, and exhaustion ends in `HALTED_BUDGET`.
- Revoking a token stops the next step of its tasks. The task state that results is TBD.
- The stdio case of the recheck is open (OQ14).
- The runner's host process, trigger, and per-step cost are unspecified (OP6).
- Reading: the database does not itself enforce the terminal-state rule, and `gatekeeper_app_rw` holds `UPDATE` on `tasks` (OP3).

## ADR-008: Injection detection is telemetry only

**Status:** Accepted (Overlord patched v2 spec).

**Context:** Database rows are untrusted and may contain instructions aimed at the calling agent. Pattern detection cannot be relied on to catch all of them.

**Decision:** `injection.ts` is telemetry only: NFKC normalization, invisible and bidi character stripping, warn mode, an `untrusted_db_content` wrapper, and `riskFlags`. Real protection stays in authorization, database roles, and human-in-the-loop approval.

**Rejected alternatives:**

- A blocking injection filter used as the security control (alternative added by the docs writer). It can be evaded and can reject benign text.

**Consequences:**

- Flagged content is still returned, labelled untrusted.
- A client may ignore the label. Safety rests on the caller being unable to cause unauthorized side effects. The limit on the human-approval layer is in ADR-004 (threat boundary).
- How "blocked" is judged for injection eval cases needs confirmation (OP7).
- `riskFlags` is non-empty for every poisoned seed row (`mcp06_untrusted_content_no_side_effect`, Card 2.3). A row split across columns still has to flag; how is OP7.

## ADR-009: CLAUDE.md holds the canonical repository rules

**Status:** Accepted (Overlord patched v2 spec).

**Context:** Coding agents and people need one set of repository rules.

**Decision:** `CLAUDE.md` is the canonical source of repository rules. `AGENTS.md` reads "See CLAUDE.md".

**Rejected alternatives:**

- Separate, duplicated rules in `AGENTS.md` (alternative added by the docs writer). The two copies would drift.

**Consequences:**

- Rule changes are made in one file.
- A tool that reads only `AGENTS.md` has to follow the pointer.

## ADR-010: Canonical manifest digest lock

**Status:** Accepted. Ed25519 asymmetric signing is deferred post-MVP.

**Context:** A change to the tool or resource manifest, including a one-word description change, can steer a calling agent and must be detected.

**Decision:** Lock the manifest with a SHA-256 digest of its canonical sorted-key form, stored in `manifest.lock.json`.

**Rejected alternatives:**

- Ed25519 asymmetric signing in the MVP (deferred post-MVP).
- Hashing non-canonical JSON (alternative added by the docs writer). Key order or formatting changes would alter the digest without a change in meaning.

**Consequences:**

- Intentional manifest changes require updating the lock file in review.
- An unsigned digest detects drift, but not an actor who can change both the manifest and the lock file.
- What a digest mismatch does (fails startup, CI, or both) is TO CONFIRM (OQ22).

## Open questions

OP1 to OP10 are the same items as OQ1 to OQ10. The text uses the OPn spelling. The full register is in [plan.md](plan.md), and the question text is in [requirements.md](requirements.md), Open questions. RESOLVED and PARTLY RESOLVED rows record Overlord fix-round decisions. All other rows are undecided. The cards that each new item blocks are listed in [requirements.md](requirements.md), Open questions.

| ID | Affects | Status |
| --- | --- | --- |
| OP1 (= OQ1) Node version range | Stack | RESOLVED: `^22.24.0 \|\| ^24.24.0 \|\| >=26.15.0` |
| OP2 (= OQ2) approval inbox residual risk | ADR-004 | PARTLY RESOLVED: boundary stated; residual risk remains |
| OP3 (= OQ3) `gatekeeper_app_rw` can bypass approval at the database level | ADR-001, ADR-004 | TO CONFIRM |
| OP4 (= OQ4) `gatekeeper_approver` grants | ADR-004, ADR-006 | PARTLY RESOLVED (may lock and update `tasks.status`; `api_tokens` read-only; audit-head grant open) |
| OP5 (= OQ5) `EXPORT_CSV_DRYRUN` source and targets | ADR-004 | PARTLY RESOLVED (`read:db` required for export request and `result_summary`; source, target meaning, generation time open) |
| OP6 (= OQ6) runner process, trigger, and costs | ADR-007 | TO CONFIRM |
| OP7 (= OQ7) meaning of "blocked" for injection cases | ADR-008 | TO CONFIRM |
| OP8 (= OQ8) AST allowlist coverage | ADR-002 | PARTLY RESOLVED (`reg*` casts rejected; operators and other casts and type names TO VERIFY) |
| OP9 (= OQ9) client compatibility with stateless mode | ADR-005 | TO VERIFY |
| OP10 (= OQ10) CLI authentication and roles | ADR-003, ADR-007 | PARTLY RESOLVED (token CLIs use `gatekeeper_token_admin`; `cancel` role and CLI authentication open) |
| OQ11 truncation at the `rows` byte cap | ADR-002 | TO CONFIRM |
| OQ12 identical `task_enqueue` replay | ADR-007 | TO CONFIRM |
| OQ13 target and task matching, rejection, expiry | ADR-004, ADR-007 | PARTLY RESOLVED (same tenant; task state at approval; terminal tasks refused) |
| OQ14 stdio identity | ADR-003, ADR-005, ADR-007 | PARTLY RESOLVED: variable names; recheck and rate limit open |
| OQ15 status and error codes | ADR-002, ADR-004, ADR-005, ADR-006 | PARTLY RESOLVED (`SQL_GUARD_REJECTED` and the ten `APPROVAL_` codes; wire mapping and other codes open) |
| OQ16 stdout ban and operator CLIs | ADR-006 | TO CONFIRM |
| OQ17 meaning of "DB state unchanged" | ADR-006, ADR-008 | TO CONFIRM |
| OQ18 p95 measurement | None | TO CONFIRM |
| OQ19 what `payload_hash` covers | ADR-004 | TO CONFIRM |
| OQ20 source of the `approved_by` value | ADR-004 | TO CONFIRM |
| OQ21 exact fields covered by the audit hash chain | ADR-006 | TO CONFIRM |
| OQ22 what a manifest digest mismatch does (fails startup, CI, or both) | ADR-010 | TO CONFIRM |
| OP11 eval timing against delivery order | Delivery plan | TO CONFIRM |
| SD1 analytics scope for query steps | ADR-003, ADR-007 | RESOLVED: `read:db` required |
| SD2 stdio rate limiting | ADR-005 | TO CONFIRM |
| SD3 audit of authenticated denials and refused approvals; bucket position | ADR-004, ADR-005, ADR-006 | TO CONFIRM (now also covers refused approvals) |
| SD4 `PROPOSE_ACTION` relation and rejection command | ADR-004, ADR-007 | TO CONFIRM |
| SD5 task state transitions | ADR-007 | PARTLY RESOLVED (terminal states named; other transitions open) |
| DB1 analytics schema and allowlist | ADR-001 | PARTLY RESOLVED (analytics shared across tenants, per-tenant isolation post-MVP; tables, columns, allowlist, seed target open) |
| DB2 owner or migration role | ADR-001 | TO CONFIRM (four roles named; no owner or migration role) |
| DB3 tenant creation and audit head row | ADR-003, ADR-006 | TO CONFIRM |
| DB4 approval statuses and stale version outcome | ADR-004 | TO CONFIRM |
| DB5 token bucket and pre-auth window algorithms | ADR-005 | TO CONFIRM |
| DB6 path from `APPROVED` back to `RUNNING` | ADR-007 | TO CONFIRM |
