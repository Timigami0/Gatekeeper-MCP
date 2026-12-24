# Architecture

gatekeeper-mcp v2 is a security-hardened TypeScript MCP gateway and bounded task runner for an internal engineering team (and coding agents such as Claude Code). It lets them inspect read-only PostgreSQL analytics and propose gated updates on `ops_tickets` without database corruption, unauthorized prompt-injection side effects, runaway loops, or auditable silent failures.

No application code exists yet. Everything below is design, not observed behaviour. Every named test is planned, not written. Decisions are in [decisions.md](decisions.md), requirements in [requirements.md](requirements.md), and per-feature detail in [feature-map.md](feature-map.md). Items labelled "proposal" or "reading" are not Overlord decisions.

## Components

| Component | Planned location | Responsibility |
| --- | --- | --- |
| Server assembly | `src/server.ts` | Registers tools and resources. A fresh server per HTTP request. |
| Gateway config | `src/config/env.ts` | Fail closed on config and secrets outside `NODE_ENV=development`. Never reads approver config. |
| Approver config | `src/config/approverEnv.ts` (proposal) | `ADMIN_APPROVE_SECRET_HASH` and `gatekeeper_approver` database credentials. Read only by operator CLIs. |
| HTTP transport | `src/transports/http.ts` | `node:http` entry point and pre-audit checks. |
| stdio transport | `src/transports/stdio.ts` | Local transport. The only file allowed to write stdout. Rejects legacy handshakes. |
| Principal | `src/auth/principal.ts` | Resolves `actorId`, `tenantId`, `scopes`. |
| Policy | `src/policy/` | `schemas.ts` (zod), `sqlGuard.ts`, `injection.ts`, `manifest.ts`, `rateLimit.ts`, `audit.ts`. |
| Database pools | `src/db/pools.ts` | Separate connections for analytics and app databases. |
| Tools | `src/tools/` | Tool and resource handlers. |
| Runner | `src/runner/executor.ts` | Executes typed task steps within budget and deadline, rechecking the requester token before each step. |
| Operator CLIs | `src/cli/` (proposed file names) | `npm run approve`, `npm run cancel`, `npm run token:create`, `npm run token:revoke`. |
| Databases | `db/` | `gatekeeper_analytics` and `gatekeeper_app`. |

```text
 agent / client            local operator's client
      | HTTP                      | stdio
      v                           v
 [transports/http]         [transports/stdio]
      \                          /
       [principal -> policy -> tools] -------> gatekeeper_analytics  (gatekeeper_ro)
                    |        |
                    |        +---------------> gatekeeper_app        (gatekeeper_app_rw)
                    |                              ^        ^
              [runner/executor] -------------------+        |
                    |                                       |
         APPROVAL_INBOX_DIR ---> operator CLI (npm run approve, gatekeeper_approver)
```

## Trust boundaries

| Boundary | Untrusted side | Control |
| --- | --- | --- |
| HTTP client to gateway | Any network caller | Body cap, Host/Origin check, pre-auth limit, Bearer auth, header/body parity, strict schemas, scopes. |
| stdio | Tool arguments from the client | The process environment is an explicitly trusted local operator boundary: `GATEKEEPER_STDIO_TENANT_ID`, `GATEKEEPER_STDIO_ACTOR_ID`, `GATEKEEPER_STDIO_SCOPES` set the identity, with no token. Arguments are still schema and policy checked. |
| SQL text to analytics database | Caller-supplied SQL | AST guard, `gatekeeper_ro` allowlist, `BEGIN READ ONLY`, timeouts, row and byte caps. For catalog reads the AST guard is the only block. |
| Database content to model | All rows | `untrusted_db_content` wrapper and `riskFlags`. Telemetry only. |
| Agent to approval | The requesting agent | `task_request_action` returns only `approvalId`. The one-time token and frozen diff go to `APPROVAL_INBOX_DIR` (files mode 0600, directory outside the agent workspace). No approve tool exists on `/mcp`. |
| Approval inbox to operator CLI | Files and arguments | Secret verification, token hash check, payload read from Postgres and confirmed by the operator, one locked transaction, `gatekeeper_approver` role. |
| Gateway to app database | A compromised gateway path | `audit_events` is append-only for `gatekeeper_app_rw` (see OP3 for the remaining gap). |

### Same-OS-user boundary

In single-OS-user development, including agents sharing the operator UID, mode 0600 on the `APPROVAL_INBOX_DIR` files does **not** block the agent from reading the token or the secret, and approver-only config is not isolated either. Such an agent can run `npm run approve`. Real human-in-the-loop isolation requires a separate OS user or host.

Card 2.2 proves code-level separation only (`approve_not_exposed_on_mcp`): a separate database role, separate env, and approval absent from `/mcp`. It does not prove shared-UID OS isolation. The residual risk stays open as OP2.

### Approver-only config

`ADMIN_APPROVE_SECRET_HASH` is stored solely in approver-only env/config that the gateway process and `gatekeeper_app_rw` cannot read or write. Unreadability by the gateway process holds only with a separate OS user or host. Proposal: `src/config/approverEnv.ts` holds it together with the `gatekeeper_approver` credentials, is read only by operator CLIs, and fails closed outside `NODE_ENV=development`. `src/config/env.ts` never reads these values.

## HTTP request pipeline

Order, fail closed at each step:

1. Body cap: 32 KB.
2. Host/Origin check.
3. Pre-auth limit: fixed-size LRU keyed by IP, 60 req/min/IP, max 10000 keys. Runs before any `api_tokens` lookup. The window algorithm is unspecified (DB5).
4. Auth: Bearer token checked against hashed `api_tokens` (not revoked, not expired). Missing or invalid returns 401.
5. Header/body parity for `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name`. A mismatch in any one is rejected. Exact casing and specification rules are TO VERIFY in Card 1.3/2.3.
6. Post-auth token bucket: atomic PostgreSQL bucket in `gatekeeper_app`, 30 calls/min/token.
7. Database audit and dispatch: scope check (wrong scope returns 403), `.strict()` zod validation, handler, audit.

Steps 1 to 5 run before any database audit write. The position of step 6 relative to step 5 is a reading (SD3).

Unauthenticated 401 and malformed floods log sampled stderr JSON plus a periodic drop-count summary (implemented in Card 2.3), and write nothing to the database. The sampling rate and summary interval are TBD. Status codes other than 401, 403, and 503 are TBD (OQ15).

stdio has no HTTP steps. It builds the principal from the environment and then applies scope, schema, policy, and audit. How the per-token bucket applies to stdio is unspecified (SD2).

## Scopes and tenancy

- Each endpoint enforces its scope ([requirements.md](requirements.md), section 4).
- **SD1.** `task_enqueue` containing any `QUERY_ANALYTICS` step, and `task_get_status` returning query step results, require `read:db` in addition to `write:task` or `read:task` respectively (else 403 / redact query results). Reading of the split: enqueue without `read:db` returns 403 and creates no task; `task_get_status` with `read:task` and without `read:db` succeeds with query step results redacted.
- **Same tenant.** `tasks.tenant_id` and `ops_tickets.tenant_id` must equal the caller's `tenant_id`, and on approval must equal each other. MCP returns `NOT_FOUND` on a mismatch.
- OP5 addition (open): if `EXPORT_CSV_DRYRUN` reads analytics data, `write:task` alone could put rows into `previewRows` without `read:db`.

## Audit behaviour

Common to both paths:

- One hash chain per `tenant_id`, serialized with `SELECT ... FROM tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE`.
- Each event records `seq`, `traceId`, `tenantId`, `actorId`, `tokenId`, `toolName`, `argsHmac`, `durationMs`, `outcome`, `riskFlags`, `prevHash`, and `rowHash`. Column names are the snake_case forms (reading).
- `argsHmac` is a keyed HMAC-SHA256. No raw arguments are stored.
- Rows from the executor and from approval are attributed to the requester or approver. Reading: `tokenId` is NULL for stdio only. The `tokenId` value on an operator CLI row, where the approver has no API token, is TBD.
- `gatekeeper://audit/recent` returns the last 50 rows of the caller's tenant. Reading: `seq`, `traceId`, `actorId`, `toolName`, `argsHmac`, `durationMs`, `outcome`, `riskFlags`, `prevHash`, `rowHash`. `tokenId` is stored, not returned.
- `audit_events` is append-only: `gatekeeper_app_rw` has SELECT/INSERT only, and a trigger rejects UPDATE and DELETE.
- Logs, errors, and audit rows carry no tokens, secrets, or PII.
- Chain hash algorithm, covered fields, and HMAC key source are TBD.

**Limit of the chain:** a compromised gateway that holds the HMAC key can append valid forged rows. The chain does not prove that a row is true.

**Reads** (for example `db_query_readonly`, `task_get_status`, resources):

1. Perform the read.
2. Insert the audit row in `gatekeeper_app`.
3. Return the result only if the insert committed. Otherwise discard it and return 503 `AUDIT_UNAVAILABLE`.

The invariant (no result without its audit row) comes from the spec. The read-then-insert order is a proposal.

**Writes** (`task_enqueue`, `task_request_action`, approval): the state change and its audit row share one `gatekeeper_app` transaction. If either fails, both roll back.

## Runner flow

1. `task_enqueue` validates a typed `steps` array (`QUERY_ANALYTICS`, `RECORD_FINDING`, `PROPOSE_ACTION`), `maxSteps`, `maxToolUnits`, and `idempotencyKey`, and applies SD1. The key is scoped to `(tenant_id, idempotency_key)`, and a `payload_hash` mismatch returns `CONFLICT`. The task stores `requested_by_token_id`, `requested_by_actor_id`, and `tenant_id`.
2. The runner claims a task with a lease (`locked_by`, `lease_expires_at`, `attempt`). The fencing values stop a stale worker from committing.
3. **Before every step**, `src/runner/executor.ts` rechecks `api_tokens` for the requester: not revoked, not expired, required scopes present. Reading: the required scopes are those of the step (`write:task`, plus `read:db` for `QUERY_ANALYTICS`). A failed recheck means the step does not run. The resulting task state is TBD.
4. Each step is unique on `(task_id, step_index)`. Execution is bounded by integer `maxToolUnits`, `deadline_at` with an `AbortSignal`, and at most 2 retries.
5. Reading: steps call the same SQL guard, database role, audit, and token recheck as the tools. A forbidden SQL step gives `SQL_GUARD_REJECTED`.
6. `PROPOSE_ACTION` leads to the approval flow. The runner never applies the action itself (reading).
7. `npm run cancel` cancels a task. It locks the `tasks` row first (reading), so cancel and approve cannot interleave:

```sql
BEGIN;
SELECT tenant_id, status FROM tasks WHERE id = $1 FOR UPDATE;
-- only from a non-terminal status (proposed table below)
UPDATE tasks SET status = 'CANCELLED' WHERE id = $1;
-- audit insert (see Hash-chain write sequence)
COMMIT;
```

Which database role `npm run cancel` uses and how it authenticates are open (OP10).

A stdio-requested task has no token row, so `requested_by_token_id` is NULL. How its recheck works is TO CONFIRM (OQ14). The recheck is never silently skipped.

Which process hosts the runner, what triggers it, and the cost of each step type are unspecified (OP6).

### Task states

Held in `tasks.status`: `PENDING`, `RUNNING`, `AWAITING_APPROVAL`, `APPROVED`, `REJECTED`, `COMPLETED`, `HALTED_BUDGET`, `FAILED`, `CANCELLED`, `EXPIRED`.

The spec names the states but not the transitions. The table below is a proposal (SD5).

| From | To | Cause |
| --- | --- | --- |
| (new) | `PENDING` | `task_enqueue` accepted |
| `PENDING` | `RUNNING` | Runner claims the lease |
| `RUNNING` | `AWAITING_APPROVAL` | `PROPOSE_ACTION` or `task_request_action` |
| `RUNNING` | `COMPLETED` | All steps done with no pending approval |
| `RUNNING` | `HALTED_BUDGET` | `maxToolUnits` reached |
| `RUNNING` | `FAILED` | Retries exhausted or deadline passed |
| `AWAITING_APPROVAL` | `APPROVED` | Successful `npm run approve` |
| `APPROVED` | `COMPLETED` | Approved action applied |
| `AWAITING_APPROVAL` | `REJECTED` | Operator rejection (command TBD) |
| `AWAITING_APPROVAL` | `EXPIRED` | Approval TTL of 15 min passed |
| Non-terminal state | `CANCELLED` | `npm run cancel` |

## Approval flow

### Request

1. `task_request_action` (`write:task`) takes `taskId`, `actionType` (`UPDATE_STATUS` or `EXPORT_CSV_DRYRUN`), `targetId`, `targetVersion`, and `payload`. All are required. A task or ticket of another tenant returns `NOT_FOUND`.
2. In one transaction with its audit row, the gateway records a pending approval (15 min TTL, `frozen_payload_json`, `payload_hash`, token hash) and moves the task to `AWAITING_APPROVAL`. Which task states it accepts is open (OQ13).
3. It writes the one-time token (`crypto.randomBytes(32)`, single use) and frozen diff to `APPROVAL_INBOX_DIR` (files mode 0600, outside the agent workspace). The database stores only the token hash. The agent receives only `approvalId`.

`requestedBy` is `tasks.requested_by_actor_id`. Whether `task_request_action` may be called by a different token from the one that created the task, and how that caller is rechecked at approval, is not specified (OQ13).

### `npm run approve`

The command connects as `gatekeeper_approver`. The order below is a reading.

1. **Secret.** Verify the supplied `ADMIN_APPROVE_SECRET` with `node:crypto` `scryptSync` and `timingSafeEqual` against `ADMIN_APPROVE_SECRET_HASH`. A wrong or missing secret stops here. scrypt parameters and hash encoding are TBD.
2. **Payload.** Read `frozen_payload_json` and `payload_hash` from Postgres. The inbox file is never trusted for payload content. Recompute the canonical SHA-256 and assert that it matches. Print the full database payload: `actionType`, `targetId`, `targetVersion`, `frozen_payload_json`, `taskId`, `tenantId`, `requestedBy`.
3. **Confirmation.** Require operator confirmation, or `--expected-payload-hash` in a non-interactive test. No lock is held while waiting.
4. **Transaction.** Run [Atomic approval transaction](#atomic-approval-transaction). It requires `tasks.status = AWAITING_APPROVAL`, `approvals.status = PENDING`, `consumed_at IS NULL`, and `expires_at > now()`, checks the token hash and tenants, rechecks the requester token, records `approved_by`, and applies the change.

A cancelled, failed, or completed task cannot be approved, and `ops_tickets` stays unchanged. A second or concurrent approval changes nothing.

**What the hash covers (proposal, OQ19):** canonical sorted-key JSON of `actionType`, `targetId`, `targetVersion`, `taskId`, `tenantId`, and `frozen_payload_json`, so a changed target is caught too. Limit: whoever can write both the payload and the hash can recompute it, so the digest detects corruption or partial tampering only. The operator reading the printed payload is the real control.

The source of the `approved_by` value is TBD. The CLI has no API token, so what supplies its "caller tenant" for the same-tenant check is also TBD; the SQL below uses the tenant of the confirmed payload and requires the task, approval, and ticket to match it.

For `UPDATE_STATUS`, the `ops_tickets` change applies only if `version` still equals `targetVersion`. A stale version writes nothing to the ticket. The resulting approval and task states are TO CONFIRM (DB4).

For `EXPORT_CSV_DRYRUN`, an in-memory CSV capped at 64 KB yields `rowCount`, `byteSize`, `sha256`, and the first 5 `previewRows` in `approvals.result_summary`. Its data source, target meaning, and generation time are unspecified (OP5).

## Deployment

- MVP: local, plus GitHub Actions CI ($0). CI targets Node 24 and 26.
- Optional development database: Neon free tier (limits and cold start TO VERIFY).
- Delivery order: Weeks 1-2 gateway hardening, database isolation, auth, audit, evals. Week 3 bounded runner and CI. Week 4 local/CI demo.
- Deferred post-MVP: Railway HTTPS deploy (optional), Ed25519 signing, `POST_WEBHOOK`, outbox, localhost admin port, express.

## Stack

Versions and dates are as stated in the spec and Overlord decisions. None were re-checked against a registry or vendor site while writing this document.

| Item | Choice | Note |
| --- | --- | --- |
| Runtime | Node.js `^22.24.0 \|\| ^24.24.0 \|\| >=26.15.0` | Dec 7 2026 security releases. Excludes 23.x, unpatched 24.x and 25.x. Node 22 EOL is April 2027, so CI targets 24/26. |
| Language | Strict TypeScript | types node for TS 6.0+ |
| MCP server | `@modelcontextprotocol/server` 2.6.0 | API names TO VERIFY in Card 1.3 |
| MCP Node adapter | `@modelcontextprotocol/node` | Version TBD. API names TO VERIFY in Card 1.3 |
| HTTP | `node:http` | express deferred |
| Protocol target | Stateless 2026-07-28 | Client compatibility TO VERIFY (OP9) |
| Validation | zod 4.6.7 | `.strict()` plus bounds |
| SQL parser | libpg-query WASM | npm latest 18.3.0. PG 16/17 compatibility and pinning TO VERIFY in Card 1.3 |
| Database | `pg` on PostgreSQL 16/17 | |
| Tests | Vitest, `StreamableHTTPClientTransport` against handler fetch, Inspector CLI | No `InMemoryTransport`. SDK API names TO VERIFY in Card 1.3 |

The third-party license audit with REUSE/REFACTOR/INSPIRATION/EXCLUDE marking (`CLAUDE.md`) is part of Card 1.1 and is re-run for later dependencies. Proposed record: `docs/third-party.md`. It has no automated test; proof is that file checked by a fresh Checker (Card 1.1, re-run 4.3).

## Source layout

```text
src/server.ts
src/config/env.ts
src/config/approverEnv.ts   proposed; operator CLIs only
src/auth/principal.ts
src/transports/stdio.ts
src/transports/http.ts
src/policy/schemas.ts
src/policy/sqlGuard.ts
src/policy/injection.ts
src/policy/manifest.ts
src/policy/rateLimit.ts
src/policy/audit.ts
src/db/pools.ts
src/tools/
src/runner/executor.ts
src/cli/approve.ts          proposed
src/cli/cancel.ts           proposed
src/cli/tokenCreate.ts      proposed
src/cli/tokenRevoke.ts      proposed
db/migrations/              0001_analytics, 0002_app, plus rollbacks
db/roles.sql
db/seed.sql                 10 poisoned + 20 benign
evals/                      adversarial-cases.json, benign-cases.json
scripts/check.sh            does not exist yet; wired in Card 1.1
docs/third-party.md         proposed; license audit record
manifest.lock.json
.github/workflows/ci.yml
```

Placement of files under `transports/` and `policy/` is a reading of the earlier v2 layout (TO CONFIRM). `admin.ts` is not part of the MVP. Operator CLI file names are not in the spec; they match [plan.md](plan.md).

## OWASP MCP Top 10 (2025 beta) coverage

Official titles have not been checked on owasp.org (TO VERIFY, including the MCP06 dual naming). Because of that, **the assignment of controls to row numbers is provisional**. Only the MCP04, MCP06, and MCP09 assignments were given by the Overlord; the others are the docs writer's proposal from unverified background knowledge. All tests are planned and not yet written. The license audit is the one control without an automated test.

| ID (title TO VERIFY) | Control (proposed mapping) | Named proof test (card) | Asserts |
| --- | --- | --- | --- |
| MCP01 | Token expiry and revocation | `mcp01_expired_or_revoked_token_401` (2.1) | HTTP 401 for each |
| MCP01 | Redaction of logs, errors, audit rows | `mcp01_no_secrets_in_logs` (2.1) | Planted token, secret, and PII absent |
| MCP01 | No token or hash in `task_get_status` | `mcp01_no_token_or_hash_leak` (3.1) | No token or hash in the response |
| MCP01 | Tokens stored only as hashes; `args_hmac` instead of raw arguments | `token_and_args_stored_hashed` (2.1) | Only a hash in `api_tokens`; 32-byte `args_hmac`; no raw argument in the audit row |
| MCP02 | Per-endpoint scope checks | `mcp02_wrong_scope_403` (2.2, extended in 3.1) | HTTP 403 per endpoint |
| MCP02 | Least-privilege roles and `CONNECT` rights | `mcp02_role_grants_denied_42501` (1.2) | SQLSTATE `42501` per role; cross-database connection refused (its SQLSTATE TO VERIFY in Card 1.2) |
| MCP02 | SD1: `read:db` for query steps and results | `mcp02_enqueue_query_requires_read_db_403` (3.1) | HTTP 403 on enqueue; results redacted on status |
| MCP02 | Token recheck before each step | `runner_token_revoked_mid_task` (3.2) | Next step does not run after revocation |
| MCP03 | Canonical manifest digest lock (ADR-010) | `mcp03_manifest_drift_detected` (2.2) | Digest mismatch on a one-word change |
| MCP04 | Lockfile plus `npm audit` (Overlord assignment) | `mcp04_ci_lockfile_and_npm_audit` (1.1 `check.sh`, 3.3 CI) | Non-zero exit on lockfile drift or audit failure |
| MCP04 | Third-party license audit | No automated test (Card 1.1, re-run 4.3) | `docs/third-party.md` checked by a fresh Checker |
| MCP05 | AST guard | `mcp05_sql_guard_rejected` (2.2) | `SQL_GUARD_REJECTED` per forbidden construct |
| MCP05 | Runner SQL goes through the guard | `runner_steps_use_guards` (3.1) | `SQL_GUARD_REJECTED` for a forbidden step |
| MCP05 | `BEGIN READ ONLY` and timeouts | `read_only_tx_and_timeouts_enforced` (2.2) | Below the guard: `25006` on write, `57014` on a long statement (TO VERIFY by real run) |
| MCP05 | Parameter parity, row cap, `.strict()` schemas | `strict_schema_bounds_and_param_parity` (2.2) | Extra key, out-of-range bound, and `$n` mismatch each refused; row cap sets `truncated` (error codes TBD, OQ15) |
| MCP06 (Overlord assignment, "Intent Flow Subversion") | `untrusted_db_content` wrapper and `riskFlags` | `mcp06_untrusted_content_no_side_effect` (2.3) | Wrapper and `riskFlags` present; no approval or ticket change |
| MCP06 | NFKC and invisible/bidi stripping | `injection_normalizes_and_flags` (2.2) | Characters handled; `riskFlags` set |
| MCP07 | Bearer auth | `mcp07_missing_or_invalid_bearer_401` (2.1) | HTTP 401 |
| MCP07 | Header/body parity, all three headers | `mcp07_header_body_mismatch_rejected` (2.1) | Exact status (TBD, OQ15) before DB audit, per header |
| MCP07 | `ADMIN_APPROVE_SECRET` verification | `mcp07_approve_wrong_secret_refused` (2.2) | With all else valid, refused; approval still `PENDING` |
| MCP07 | Task-state condition on approval | `approve_requires_awaiting_approval` (2.2) | Refused; `ops_tickets` unchanged |
| MCP07 | Approval token, expiry, tenant, requester scope | `approve_negative_inputs_refused` (2.2) | Each case refused separately |
| MCP07 | Database-authoritative payload digest | `approve_payload_hash_mismatch_refused` (2.2) | Altered payload or wrong expected hash refused; inbox edits have no effect |
| MCP07 | Random single-use token, file mode 0600 | `approval_token_random_single_use_0600` (2.2) | 32 bytes, mode 0600, second use refused |
| MCP07 | Host/Origin check and body cap | `host_origin_and_body_cap_rejected` (2.1) | Each refused before auth (codes TBD, OQ15) |
| MCP08 | Audit field list | `audit_event_fields_complete` (2.1) | All twelve fields stored |
| MCP08 | Fail-closed reads | `mcp08_audit_unavailable_fails_closed` (2.2) | 503 `AUDIT_UNAVAILABLE`, no data |
| MCP08 | Writes share the audit transaction | `mcp08_write_rolls_back_on_audit_failure` (3.1) | Enqueue, request, and approve rolled back |
| MCP08 | Per-tenant hash chain and lock | `mcp08_chain_detects_tamper` (2.1) | Altered row fails verification; concurrent appends give one chain |
| MCP08 | Pre-auth shedding and drop-count summary | `mcp08_flood_zero_db_rows_drop_summary` (2.3) | Zero DB rows, zero `api_tokens` lookups once shed, summary present |
| MCP08 | Append-only trigger | `audit_trigger_blocks_privileged_role` (1.2) | `42501` raised by the trigger for a role holding `UPDATE`/`DELETE` |
| MCP09 | Single manifest plus mandatory auth (Overlord assignment) | `mcp09_single_manifest_and_auth_required` (2.2) | Registered tools equal the manifest; every `/mcp` call without auth gets 401 |
| MCP09 | Approval not exposed on `/mcp` | `approve_not_exposed_on_mcp` (2.2) | No approve tool; separate config and DB role |
| MCP10 | Tenant filter | `mcp10_cross_tenant_not_found` (2.2, 3.1) | `NOT_FOUND`, or zero foreign rows |
| MCP10 | `ttlMs` 0 and `cacheScope` private | `mcp10_resources_ttl0_private` (2.2) | Both exact values |
| MCP10 | 65536-byte `rows` cap | `mcp10_byte_cap_enforced` (2.2) | `CELL_TRUNCATED`; `rows` within the cap |

stdio takes identity from the environment without a token, so "mandatory auth" under MCP09 applies to HTTP; stdio relies on the local operator boundary (TO CONFIRM).

## Data model and database roles

This is a design. No SQL in this document has been executed, so its syntax and behaviour on PostgreSQL 16/17 are TO VERIFY in Card 1.2.

### Databases

| Database | Holds | Runtime roles that may connect |
| --- | --- | --- |
| `gatekeeper_analytics` | Data read by `db_list_schema`, `db_query_readonly`, and `QUERY_ANALYTICS` steps | `gatekeeper_ro` |
| `gatekeeper_app` | `tenants`, `api_tokens`, `ops_tickets`, `tasks`, `task_steps`, `approvals`, `audit_events`, `tenant_audit_heads`, `rate_buckets` | `gatekeeper_app_rw`, `gatekeeper_approver` |

Two-database isolation blocks `gatekeeper_ro` from seeing `gatekeeper_app`. Inside `gatekeeper_analytics`, only the libpg-query SQL guard blocks `pg_catalog` reads. Database grants do not. Cluster-wide catalogs, such as database and role names, also stay visible to SQL that gets past the guard.

**Analytics contents are TO CONFIRM** (DB1). The spec specifies no analytics table, column, or allowlist entry. The `analytics` schema name is a reading of `search_path` `analytics`.

### Connection rights

```sql
REVOKE CONNECT ON DATABASE gatekeeper_app FROM PUBLIC, gatekeeper_ro;
GRANT CONNECT ON DATABASE gatekeeper_app TO gatekeeper_app_rw;
GRANT CONNECT ON DATABASE gatekeeper_app TO gatekeeper_approver;

REVOKE CONNECT ON DATABASE gatekeeper_analytics FROM PUBLIC, gatekeeper_app_rw, gatekeeper_approver;
GRANT CONNECT ON DATABASE gatekeeper_analytics TO gatekeeper_ro;
```

Proposal: also revoke `TEMPORARY` on both databases from `PUBLIC`, and install no cross-database extension.

### `gatekeeper_app` schema (proposed)

Everything in this sketch is **proposed** (names, types, keys, constraints, indexes) unless its line is marked `spec`. A `spec` mark covers the name or rule (from the spec or an Overlord decision), not the SQL type or the snake_case spelling.

```sql
CREATE TYPE ops_ticket_status AS ENUM ('OPEN','IN_REVIEW','RESOLVED','ESCALATED');  -- spec
CREATE TYPE task_status AS ENUM (                                                    -- spec
  'PENDING','RUNNING','AWAITING_APPROVAL','APPROVED','REJECTED',
  'COMPLETED','HALTED_BUDGET','FAILED','CANCELLED','EXPIRED');
CREATE TYPE step_type AS ENUM ('QUERY_ANALYTICS','RECORD_FINDING','PROPOSE_ACTION'); -- spec
CREATE TYPE action_type AS ENUM ('UPDATE_STATUS','EXPORT_CSV_DRYRUN');               -- spec
CREATE TYPE approval_status AS ENUM ('PENDING','APPROVED','REJECTED','EXPIRED');     -- only PENDING is spec

CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),          -- spec (tenantId)
  actor_id    text NOT NULL,                                  -- spec (actorId)
  token_hash  bytea NOT NULL UNIQUE,                          -- spec (hashed); algorithm TBD
  scopes      text[] NOT NULL                                 -- spec (scopes)
              CHECK (scopes <@ ARRAY['read:db','write:task','read:task','read:audit']),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,                           -- spec (expiry)
  revoked_at  timestamptz,                                    -- spec (revocation)
  UNIQUE (tenant_id, id)
);

CREATE TABLE ops_tickets (                                    -- spec: exactly these four columns
  id          uuid PRIMARY KEY,                               -- spec
  tenant_id   uuid NOT NULL REFERENCES tenants (id),          -- spec
  status      ops_ticket_status NOT NULL,                     -- spec
  version     integer NOT NULL CHECK (version >= 1),          -- spec
  UNIQUE (tenant_id, id)
);

CREATE TABLE tasks (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES tenants (id),       -- spec
  requested_by_token_id  uuid,                                        -- spec; NULL for stdio only (reading)
  requested_by_actor_id  text NOT NULL,                               -- spec
  idempotency_key        text NOT NULL,                               -- spec
  payload_hash           bytea NOT NULL,                              -- spec (idempotency; not the approval hash)
  title                  text NOT NULL,                               -- spec
  description            text NOT NULL,                               -- spec
  acceptance_criteria    jsonb NOT NULL,                              -- spec
  max_steps              integer NOT NULL CHECK (max_steps BETWEEN 1 AND 20),        -- spec
  max_tool_units         integer NOT NULL CHECK (max_tool_units BETWEEN 1 AND 100),  -- spec
  tool_units_used        integer NOT NULL DEFAULT 0,
  status                 task_status NOT NULL DEFAULT 'PENDING',      -- spec
  deadline_at            timestamptz NOT NULL,                        -- spec; duration TBD
  locked_by              text,                                        -- spec
  lease_expires_at       timestamptz,                                 -- spec
  attempt                integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),            -- spec
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),                                -- spec
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, requested_by_token_id) REFERENCES api_tokens (tenant_id, id),
  CHECK (tool_units_used BETWEEN 0 AND max_tool_units),
  CHECK ((locked_by IS NULL) = (lease_expires_at IS NULL))
);
CREATE INDEX tasks_claimable ON tasks (status, lease_expires_at)
  WHERE status IN ('PENDING','RUNNING');

CREATE TABLE task_steps (
  task_id      uuid NOT NULL REFERENCES tasks (id),           -- spec
  step_index   integer NOT NULL CHECK (step_index BETWEEN 0 AND 19),  -- spec
  step_type    step_type NOT NULL,                            -- spec
  input        jsonb NOT NULL,
  output       jsonb,                                         -- contents unspecified (OP6)
  retry_count  integer NOT NULL DEFAULT 0 CHECK (retry_count BETWEEN 0 AND 2),  -- spec: max 2 retries
  finished_at  timestamptz,
  PRIMARY KEY (task_id, step_index)                           -- spec: unique pair
);

CREATE TABLE approvals (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL,
  task_id              uuid NOT NULL,                              -- spec (taskId)
  action_type          action_type NOT NULL,                       -- spec
  target_id            text NOT NULL,                              -- spec; no FK while OP5 is open
  target_version       integer NOT NULL,                           -- spec
  frozen_payload_json  jsonb NOT NULL,                             -- spec
  payload_hash         bytea NOT NULL CHECK (octet_length(payload_hash) = 32),  -- spec: SHA-256
  token_hash           bytea NOT NULL UNIQUE,                      -- spec; algorithm TBD
  status               approval_status NOT NULL DEFAULT 'PENDING', -- spec (PENDING)
  result_summary       jsonb,                                      -- spec
  approved_by          text,                                       -- spec; value source TBD
  created_at           timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz NOT NULL DEFAULT now() + interval '15 minutes',  -- spec: 15 min TTL
  consumed_at          timestamptz,                                -- spec
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks (tenant_id, id),
  CHECK (expires_at <= created_at + interval '15 minutes'),
  CHECK (status <> 'PENDING' OR (consumed_at IS NULL AND approved_by IS NULL)),
  CHECK (status <> 'APPROVED' OR (consumed_at IS NOT NULL AND approved_by IS NOT NULL))
);
CREATE INDEX approvals_by_task ON approvals (task_id);

CREATE TABLE audit_events (
  tenant_id    uuid NOT NULL REFERENCES tenants (id),          -- spec
  seq          bigint NOT NULL CHECK (seq >= 1),               -- spec
  trace_id     text NOT NULL,                                  -- spec; format TBD
  actor_id     text NOT NULL,                                  -- spec
  token_id     uuid,                                           -- spec
  tool_name    text NOT NULL,                                  -- spec; value for operator CLIs TBD
  args_hmac    bytea NOT NULL CHECK (octet_length(args_hmac) = 32),  -- spec: HMAC-SHA256
  duration_ms  integer NOT NULL CHECK (duration_ms >= 0),      -- spec
  outcome      text NOT NULL,                                  -- spec; value set TBD
  risk_flags   text[] NOT NULL DEFAULT '{}',                   -- spec; flag names TBD
  prev_hash    bytea,                                          -- spec
  row_hash     bytea NOT NULL,                                 -- spec; algorithm TBD
  created_at   timestamptz NOT NULL,                           -- set by the writer so it can be hashed
  PRIMARY KEY (tenant_id, seq),                                -- also serves the last-50 read
  FOREIGN KEY (tenant_id, token_id) REFERENCES api_tokens (tenant_id, id),
  CHECK ((seq = 1) = (prev_hash IS NULL))
);

CREATE TABLE tenant_audit_heads (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants (id),        -- spec
  last_seq   bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  head_hash  bytea,
  CHECK ((last_seq = 0) = (head_hash IS NULL))
);

CREATE TABLE rate_buckets (
  token_id           uuid PRIMARY KEY REFERENCES api_tokens (id),  -- spec: per token
  tokens             integer NOT NULL CHECK (tokens BETWEEN 0 AND 30),  -- spec: 30/min
  window_started_at  timestamptz NOT NULL
);
```

Proposed fencing rule: a runner commits step results only where `id`, `locked_by`, and `attempt` match its claim and `lease_expires_at` is after `now()`.

**Token bucket (proposal).** One atomic statement in its own short transaction, integer only. The bucket refills to 30 once 60 seconds have passed since the window started. No returned row means the call is limited. A bucket keyed by `token_id` cannot represent stdio (SD2).

```sql
INSERT INTO rate_buckets AS b (token_id, tokens, window_started_at)
VALUES ($1, 29, now())
ON CONFLICT (token_id) DO UPDATE SET
  tokens = CASE WHEN b.window_started_at <= now() - interval '60 seconds'
                THEN 29 ELSE b.tokens - 1 END,
  window_started_at = CASE WHEN b.window_started_at <= now() - interval '60 seconds'
                THEN now() ELSE b.window_started_at END
WHERE b.window_started_at <= now() - interval '60 seconds' OR b.tokens > 0
RETURNING b.tokens;
```

### Roles and grants

Roles are cluster-wide and defined in `db/roles.sql`, which holds no passwords. Proposal: a separate owner role, used by no runtime process, owns all objects and runs migrations (DB2). A table owner or superuser can get around the grants and the trigger below.

**What the spec and Overlord decisions state:**

| Role | `gatekeeper_analytics` | `gatekeeper_app` |
| --- | --- | --- |
| `gatekeeper_ro` | `SELECT` on an allowlist only | No access |
| `gatekeeper_app_rw` | No access | Operational read/write. `audit_events`: `SELECT`/`INSERT` only, with `UPDATE`/`DELETE`/`TRUNCATE` revoked |
| `gatekeeper_approver` | No access | Operator role on `approvals`, `ops_tickets`, `api_tokens`; `INSERT` on `audit_events`; may lock and update `tasks.status` |

**Per-table grants** on `gatekeeper_app`. The column lists and every grant not stated above are **proposals**, including those that depend on OP3 and OP4. No runtime role gets `DELETE` or `TRUNCATE`.

```sql
-- in gatekeeper_analytics
GRANT USAGE ON SCHEMA analytics TO gatekeeper_ro;
-- GRANT SELECT ON analytics.<table> TO gatekeeper_ro;   -- one per allowlisted table; names TBD (DB1)

-- in gatekeeper_app (assumes the tables live in schema public: proposal)
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO gatekeeper_app_rw, gatekeeper_approver;

-- gatekeeper_app_rw
GRANT SELECT ON tenants, api_tokens, ops_tickets TO gatekeeper_app_rw;          -- ops_tickets: proposal (OP3)
GRANT SELECT, INSERT, UPDATE ON tasks, task_steps, rate_buckets TO gatekeeper_app_rw;
GRANT SELECT ON approvals TO gatekeeper_app_rw;
GRANT INSERT (id, tenant_id, task_id, action_type, target_id, target_version,
              frozen_payload_json, payload_hash, token_hash, result_summary)
  ON approvals TO gatekeeper_app_rw;                                            -- proposal (OP3)
GRANT SELECT, INSERT ON audit_events TO gatekeeper_app_rw;                      -- spec
GRANT SELECT, UPDATE ON tenant_audit_heads TO gatekeeper_app_rw;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_events FROM gatekeeper_app_rw;         -- spec

-- gatekeeper_approver
GRANT SELECT ON tenants, api_tokens, ops_tickets, tasks, task_steps, approvals
  TO gatekeeper_approver;
GRANT INSERT ON api_tokens TO gatekeeper_approver;                              -- proposal (OP10)
GRANT UPDATE (revoked_at) ON api_tokens TO gatekeeper_approver;                 -- proposal (OP10)
GRANT UPDATE (status, version) ON ops_tickets TO gatekeeper_approver;
GRANT UPDATE (status) ON tasks TO gatekeeper_approver;
GRANT UPDATE (status, consumed_at, approved_by) ON approvals TO gatekeeper_approver;
GRANT INSERT ON audit_events TO gatekeeper_approver;                            -- spec; no SELECT
GRANT SELECT ON tenant_audit_heads TO gatekeeper_approver;                      -- proposal (OP4)
GRANT UPDATE (last_seq, head_hash) ON tenant_audit_heads TO gatekeeper_approver; -- proposal (OP4)
```

`gatekeeper_ro` gets nothing in `gatekeeper_app`.

- **OP3 (proposal).** `gatekeeper_app_rw` inserts into `approvals` only the listed columns and cannot update it. It therefore cannot create an already approved or longer-lived approval, or change one later. It could still update `tasks` (for example mark a task `APPROVED` or `COMPLETED`, or alter its requester columns) without changing a ticket. Expiry is then read from `expires_at` rather than written to `approvals.status`, and `result_summary` must be known at insert time (OP5). Without this proposal, approval is enforced only by application code.
- **OP4 (proposal for the audit head).** Keeping `head_hash` in `tenant_audit_heads` means `gatekeeper_approver` needs no `SELECT` on `audit_events`. It does need `SELECT` and `UPDATE` on the head row, which the stated grants do not include.

### Session settings

The spec requires role GUCs on a direct connection plus `SET LOCAL` in every transaction. Reading: "direct" means not through a transaction-mode pooler (Neon connection behaviour TO VERIFY).

```sql
-- db/roles.sql: defaults applied at connection start
ALTER ROLE gatekeeper_ro SET statement_timeout = '3000ms';
ALTER ROLE gatekeeper_ro SET lock_timeout = '1000ms';
ALTER ROLE gatekeeper_ro SET idle_in_transaction_session_timeout = '5000ms';
ALTER ROLE gatekeeper_ro SET search_path = analytics;

-- every gatekeeper_ro transaction
BEGIN READ ONLY;
SET LOCAL statement_timeout = '3000ms';
SET LOCAL lock_timeout = '1000ms';
SET LOCAL idle_in_transaction_session_timeout = '5000ms';
SET LOCAL search_path = analytics;
```

The values are the spec's `db_query_readonly` values. Settings for `gatekeeper_app_rw` and `gatekeeper_approver` are TBD. A session can override these settings itself, so they are not an authorization control; the AST guard must reject calls that change them.

Reading: called below the guard, a write inside `BEGIN READ ONLY` is expected to give SQLSTATE `25006` and a non-granted object `42501`. Exact precedence is TO VERIFY in Card 1.2 by a real run. Through `db_query_readonly`, guard cases assert `SQL_GUARD_REJECTED`.

### Append-only audit trigger

```sql
CREATE FUNCTION audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER audit_events_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
```

- This trigger does not fire on `TRUNCATE`, which only the privilege blocks. Proposal: add a `BEFORE TRUNCATE` statement trigger as well.
- `gatekeeper_app_rw` is stopped by the privilege check before any trigger runs. To test the trigger itself, use a role that holds `UPDATE` and `DELETE`; otherwise removing the trigger would leave the test green.

### Hash-chain write sequence

Proposed sequence, at `READ COMMITTED`. For writes, the state change comes first in the same transaction, and the tenant's head row is locked last so the lock is held briefly.

```sql
BEGIN;
-- SET LOCAL ...; then the state change, if any
SELECT last_seq, head_hash
  FROM tenant_audit_heads
 WHERE tenant_id = $1
   FOR UPDATE;                                   -- spec; no row: roll back (fail closed)
-- application computes seq = last_seq + 1, prev_hash = head_hash,
-- and row_hash over prev_hash and the event
INSERT INTO audit_events
  (tenant_id, seq, trace_id, actor_id, token_id, tool_name, args_hmac,
   duration_ms, outcome, risk_flags, prev_hash, row_hash, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13);  -- no RETURNING: it would require SELECT
UPDATE tenant_audit_heads SET last_seq = $2, head_hash = $12 WHERE tenant_id = $1;
COMMIT;
```

`FOR UPDATE` locks nothing when the row is missing, so each tenant's head row must be created together with the tenant (DB3). The key `(tenant_id, seq)` also rejects a forked sequence number.

### Atomic approval transaction

Run by `npm run approve` as `gatekeeper_approver`, after the secret check, payload print, and confirmation. The lock order (`tasks` first, then `approvals`) and the statement layout are a reading. Any failed check or any statement that returns or changes no row, except where noted, rolls back the whole transaction.

```sql
BEGIN;
-- SET LOCAL ... (values TBD)

-- 1. lock the task first; require status = 'AWAITING_APPROVAL' and tenant_id = $2
SELECT tenant_id, status, requested_by_token_id, requested_by_actor_id
  FROM tasks
 WHERE id = $1 AND tenant_id = $2
   FOR UPDATE;

-- 2. lock the approval and re-read it
SELECT tenant_id, action_type, target_id, target_version,
       frozen_payload_json, payload_hash, status, consumed_at, expires_at
  FROM approvals
 WHERE id = $3 AND task_id = $1 AND tenant_id = $2
   FOR UPDATE;
-- require payload_hash = the confirmed hash. Proposal: also recompute the hash
-- from this locked row, so a payload changed after confirmation is refused.

-- 3. recheck the requester token; also require the scopes of the work
--    (NULL requested_by_token_id: stdio, TO CONFIRM (OQ14); never skipped silently)
SELECT scopes
  FROM api_tokens
 WHERE id = $4 AND tenant_id = $2
   AND revoked_at IS NULL AND expires_at > now();

-- 4. consume
UPDATE approvals
   SET status = 'APPROVED', consumed_at = now(), approved_by = $5
 WHERE id = $3 AND task_id = $1 AND tenant_id = $2
   AND token_hash = $6
   AND payload_hash = $7
   AND status = 'PENDING'
   AND consumed_at IS NULL
   AND expires_at > now()
RETURNING action_type, target_id, target_version, frozen_payload_json;

-- 5. UPDATE_STATUS only: ticket change, joined on tenant and version
UPDATE ops_tickets AS o
   SET status = $8, version = o.version + 1
  FROM tasks AS t
 WHERE t.id = $1 AND t.tenant_id = $2
   AND o.tenant_id = t.tenant_id
   AND o.id = $9
   AND o.version = $10;              -- $10 = target_version
-- zero rows: stale version or foreign ticket; the ticket is untouched.
-- Resulting approval and task states TO CONFIRM (DB4).

-- 6. task status; $11 follows the proposed state table (SD5, DB6)
UPDATE tasks SET status = $11
 WHERE id = $1 AND tenant_id = $2 AND status = 'AWAITING_APPROVAL';

-- 7. audit: lock the head row, insert, update the head (sequence above),
--    attributed to the approver
COMMIT;
```

Privileges used: `SELECT` on `tasks`, `approvals`, `api_tokens`, `ops_tickets`, `tenant_audit_heads`; the column `UPDATE` grants on `approvals`, `ops_tickets`, `tasks`, `tenant_audit_heads` (`SELECT ... FOR UPDATE` also needs one of these); and `INSERT` on `audit_events`. All are in the grant list above, the audit-head ones as proposals (OP4).

Proposed rule: every writer of `ops_tickets` increments `version`.

### Migrations and rollback notes

Creating the two databases is a bootstrap step outside the migrations (proposal), because `CREATE DATABASE` cannot run inside a transaction. Proposed order: bootstrap, `0001_analytics`, `0002_app`, `db/roles.sql` (role creation, connection rights, grants, settings). Each migration runs in one transaction. The migration runner and version tracking are TBD.

| Migration | Applies to | Contents | Rollback notes |
| --- | --- | --- | --- |
| `0001_analytics` | `gatekeeper_analytics` | `analytics` schema and its tables (TO CONFIRM) | Drop the named tables, then the schema, without `CASCADE`, so an unexpected object stops the rollback. Table data is lost. |
| `0002_app` | `gatekeeper_app` | The enum types, nine tables, indexes, audit function, and trigger | Drop in reverse dependency order: `rate_buckets`, `tenant_audit_heads`, `audit_events`, `approvals`, `task_steps`, `tasks`, `ops_tickets`, `api_tokens`, `tenants`, then the function and types. **Destroys tokens, approvals, and the audit chain.** Export anything that must be kept first. Needs the owner role. |

`db/roles.sql` is not a versioned migration. To undo it, revoke its database and object privileges, restore any `PUBLIC` privileges it revoked if they are wanted, then drop the three roles. Check first that no other database in the cluster uses them.

## Open questions

OP1 to OP10 are the same items as OQ1 to OQ10; the text uses the OPn spelling. The full register is in [plan.md](plan.md), and the question text is in [requirements.md](requirements.md), Open questions. RESOLVED and PARTLY RESOLVED rows record Overlord fix-round decisions. All other rows are undecided. "Proposal" means not decided.

| ID | Question | Status |
| --- | --- | --- |
| OP1 (= OQ1) | Node version range | RESOLVED: `^22.24.0 \|\| ^24.24.0 \|\| >=26.15.0` |
| OP2 (= OQ2) | A process sharing the operator's OS user can read the token and secret and run `npm run approve` | PARTLY RESOLVED: boundary stated; residual risk remains |
| OP3 (= OQ3) | `gatekeeper_app_rw` could bypass approval at the database level. Proposal: `SELECT` only on `ops_tickets`, no `UPDATE` on `approvals` | TO CONFIRM |
| OP4 (= OQ4) | `gatekeeper_approver` grants | PARTLY RESOLVED: may lock and update `tasks.status`; audit-head grant open |
| OP5 (= OQ5) | `EXPORT_CSV_DRYRUN` source, targets, and analytics rows in `previewRows` without `read:db` | TO CONFIRM |
| OP6 (= OQ6) | Runner process, trigger, `RECORD_FINDING` contents, step costs | TO CONFIRM |
| OP7 (= OQ7) | Meaning of "blocked" for injection cases | TO CONFIRM |
| OP8 (= OQ8) | AST allowlist does not cover operators, casts, type names | TO VERIFY with libpg-query in Card 1.3 |
| OP9 (= OQ9) | Client compatibility with stateless 2026-07-28 | TO VERIFY in Card 1.3 |
| OP10 (= OQ10) | Authentication and database roles of `cancel`, `token:create`, `token:revoke` | TO CONFIRM |
| OQ11 | Truncation at the `rows` byte cap | TO CONFIRM |
| OQ12 | Result of an identical `task_enqueue` replay | TO CONFIRM |
| OQ13 | Target and task matching, accepted task states, rejection, expiry | PARTLY RESOLVED: same tenant and task state at approval |
| OQ14 | stdio recheck and rate limit | PARTLY RESOLVED: variable names |
| OQ15 | Status and error codes | PARTLY RESOLVED: `SQL_GUARD_REJECTED` |
| OQ16 | Whether the stdout ban covers operator CLIs | TO CONFIRM |
| OQ17 | Meaning of "DB state unchanged" | TO CONFIRM |
| OQ18 | p95 measurement | TO CONFIRM |
| OQ19 | What `payload_hash` covers | TO CONFIRM |
| OP11 | Eval timing against delivery order | TO CONFIRM |
| SD1 | Analytics scope for query steps and results | RESOLVED: `read:db` required |
| SD2 | stdio rate limiting | TO CONFIRM |
| SD3 | Audit of authenticated denials; bucket position | TO CONFIRM |
| SD4 | `PROPOSE_ACTION` relation to `task_request_action`; rejection command | TO CONFIRM |
| SD5 | Task state transitions | TO CONFIRM |
| DB1 | Analytics tables, columns, `SELECT` allowlist, and seed target database | TO CONFIRM |
| DB2 | Owner or migration role | TO CONFIRM |
| DB3 | Tenant creation and its audit head row | TO CONFIRM |
| DB4 | Approval statuses and stale version outcome | TO CONFIRM |
| DB5 | Token bucket and pre-auth window algorithms | TO CONFIRM |
| DB6 | Path from `APPROVED` back to `RUNNING` | TO CONFIRM |
