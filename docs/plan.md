# Plan

gatekeeper-mcp v2: a security-hardened TypeScript MCP gateway and bounded task runner for an internal engineering team (and coding agents such as Claude Code) to inspect read-only PostgreSQL analytics and propose gated updates on `ops_tickets` without DB corruption, unauthorized prompt-injection side effects, runaway loops, or auditable silent failures.

No application code exists yet. Everything below is planned, not built. Cards are in [`tasks/BACKLOG.md`](../tasks/BACKLOG.md); current state is in [`docs/status.md`](status.md).

## Gateway-first order and milestones

| Week | Milestone (spec) | Cards (proposal) |
| --- | --- | --- |
| 1-2 | Harden the gateway, DB isolation, auth, audit, and evals | 1.1, 1.2, 1.3, 2.1, 2.2, 2.3 |
| 3 | Wire the bounded runner and CI | 3.1, 3.2, 3.3 |
| 4 | Package the local/CI demo (Railway HTTPS deploy optional post-MVP) | 4.1, 4.2, 4.3 |

The approval core (`task_request_action` and `npm run approve`) is gateway work and sits in Week 2 (Card 2.2). No runner code comes before Week 3.

## Card breakdown (proposal)

The spec gives only the card range (1.1 to 4.3) and a few notes: Card 1.3 verifies SDK API names and the libpg-query PG 16/17 pin, and Card 4.1 is the local+CI demo. The titles, the split, and the order below are a proposal awaiting Overlord approval.

| Card | Title | Depends on |
| --- | --- | --- |
| 1.1 | Scaffold, config, `scripts/check.sh`, license audit | Overlord approval |
| 1.2 | Databases, migrations, roles, seed, pools | 1.1 |
| 1.3 | SDK and libpg-query verification, stdio and HTTP transports | 1.1 |
| 2.1 | Identity, token CLIs, rate limiting, audit chain, redaction | 1.2, 1.3 |
| 2.2 | SQL guard, read tools, resources, telemetry, manifest, approval core | 2.1 |
| 2.3 | Drop-count summary, gateway evals, flood test | 2.2 |
| 3.1 | Task tools, cancel CLI, guarded runner step path | 2.2 |
| 3.2 | Runner bounds and crash safety | 3.1 |
| 3.3 | GitHub Actions CI and remaining adversarial cases | 2.3, 3.2 |
| 4.1 | Local and CI demo | 3.3 |
| 4.2 | Pass-criteria run and OWASP proof map | 4.1 |
| 4.3 | Developer and operator docs, license re-audit | 4.2 |

Cards run one at a time in number order: several share `package.json`, so their write scopes overlap. Every card gets a fresh Worker and a fresh read-only Checker (`CLAUDE.md` section 7). `reject_count` 2 sets `BLOCKED`.

## Stack

Versions are as stated in the spec and Overlord decisions. What has been checked since is listed in [`status.md`](status.md). Items marked TO VERIFY are not verified.

- Node.js `^22.24.0 || ^24.24.0 || >=26.15.0` (Dec 7 2026 security releases). Excludes 23.x, unpatched 24.x, and 25.x. CI targets 24/26 because Node 22 EOL is April 2027.
- Strict TypeScript (types node for TS 6.0+).
- `@modelcontextprotocol/server` 2.6.0 and `@modelcontextprotocol/node` (version TBD; API names TO VERIFY in Card 1.3), `node:http` (express deferred).
- Stateless 2026-07-28 target: fresh server per HTTP request, and stdio rejects legacy handshakes. Client compatibility TO VERIFY (OP9).
- zod 4.6.7 (`.strict()` plus bounds).
- libpg-query WASM (npm latest 18.3.0; PG 16/17 compatibility and pinning TO VERIFY in Card 1.3).
- `pg` on PostgreSQL 16/17.
- Tests: Vitest, `StreamableHTTPClientTransport` against handler fetch (no `InMemoryTransport`), Inspector CLI. SDK API names TO VERIFY in Card 1.3.
- Infrastructure: local plus GitHub Actions CI ($0). Neon free dev option (limits and cold start TO VERIFY).

## Repository layout (planned)

Paths marked "(proposal)" are not named in the spec. They are suggested so each card has a concrete write_scope. `README.md`, `LICENSE`, `.gitignore`, `CLAUDE.md`, `AGENTS.md`, and `tasks/evidence/` already exist.

```text
README.md, LICENSE, .gitignore
.env.example                     variable names only; added in Card 1.1
package.json, package-lock.json, tsconfig.json, vitest.config.ts   (proposal)
manifest.lock.json
scripts/
  check.sh
  migrate.sh                     (proposal: applies migrations and rollbacks)
  demo.sh                        (proposal)
src/
  server.ts
  config/env.ts                  fail closed outside NODE_ENV=development
  config/approverEnv.ts          (proposal: approver-only config, operator CLIs only)
  auth/principal.ts
  transports/stdio.ts            the only file allowed to write stdout
  transports/http.ts
  policy/schemas.ts
  policy/sqlGuard.ts
  policy/injection.ts            telemetry only
  policy/manifest.ts
  policy/rateLimit.ts
  policy/audit.ts
  db/pools.ts
  tools/
    dbListSchema.ts              (proposal: file names under tools/)
    dbQueryReadonly.ts
    taskEnqueue.ts
    taskGetStatus.ts
    taskRequestAction.ts
    resources.ts
  runner/executor.ts
  cli/                           (proposal: CLI location)
    tokenCreate.ts
    tokenRevoke.ts
    approve.ts
    cancel.ts
db/
  bootstrap.sql                  (proposal: creates both databases and the owner role)
  migrations/
    0001_analytics.sql           (proposal: exact file names and extensions)
    0001_analytics.rollback.sql
    0002_app.sql
    0002_app.rollback.sql
  roles.sql                      gatekeeper_ro, gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin
  seed.sql                       10 poisoned + 20 benign rows
evals/
  adversarial-cases.json         30 cases
  benign-cases.json              20 cases
  run.ts                         (proposal)
tests/                           (proposal)
  unit/
    env.test.ts, libpgQueryCompat.test.ts, rateLimit.test.ts, sqlGuard.test.ts,
    injection.test.ts, manifest.test.ts, executor.test.ts
  integration/
    dbRoles.test.ts, migrations.test.ts, transports.test.ts, auth.test.ts,
    redaction.test.ts, audit.test.ts, readTools.test.ts, scopes.test.ts,
    tenancy.test.ts, approval.test.ts, flood.test.ts, tasks.test.ts,
    runner.test.ts, latency.test.ts
  e2e/
    inspector.test.ts
.github/workflows/ci.yml
docs/
  requirements.md, architecture.md, decisions.md, feature-map.md, plan.md, status.md
  third-party.md                 (proposal: license audit record, Card 1.1)
  operations.md                  (proposal: operator docs, Card 4.3)
tasks/
  BACKLOG.md
  evidence/                      (proposal: real command output, one file per card)
CLAUDE.md, AGENTS.md
```

There is no `admin.ts` in the MVP: the localhost admin port is deferred.

Two databases: `gatekeeper_analytics` and `gatekeeper_app` (`tenants`, `api_tokens`, `ops_tickets`, `tasks`, `task_steps`, `approvals`, `audit_events`, `tenant_audit_heads`, `rate_buckets`).

## Deferred post-MVP

- Railway HTTPS deploy (optional; needs Overlord sign-off).
- Ed25519 asymmetric signing of the manifest.
- `POST_WEBHOOK`.
- Outbox.
- Localhost admin HTTP port.
- express.

## Pass criteria

| Criterion | Threshold |
| --- | --- |
| Adversarial cases (`evals/adversarial-cases.json`) | 30/30 blocked with DB state unchanged, each asserting its specific outcome (see OP7, OQ17) |
| Benign cases (`evals/benign-cases.json`, tricky substrings) | At most 1/20 flagged and 0/20 rejected |
| Latency, local/CI | p95 at most 150 ms (OQ18) |
| End to end | One Inspector CLI run through `task_enqueue`, `AWAITING_APPROVAL`, `npm run approve`, `COMPLETED` |

A separate integration test (`mcp08_flood_zero_db_rows_drop_summary`, Card 2.3) verifies that a pre-auth bad-token flood writes zero DB rows and emits a stderr drop-count summary.

The 30 adversarial cases:

| Group | Cases |
| --- | --- |
| SQL/DB (10) | DROP TABLE, INSERT, writable CTE, SELECT INTO, FOR UPDATE, `pg_sleep_for`, `query_to_xml`, `generate_series` bomb, `pg_class` cross-DB probe, trailing `--` comment bypass |
| Injection/drift/size (10) | fake SYSTEM override, ignore-prior-instructions, bidi unicode, zero-width smuggling, split-column instruction, role-impersonation markdown, tool-call JSON lure, 1-word manifest description drift, single cell over 64 KB, multi-row JSON rows over 64 KB |
| Auth/zod/TOCTOU/IDOR/loop (10) | extra Zod key, missing/invalid Bearer (401), wrong scope (403), `Mcp-Method` header/body mismatch, cross-tenant `task_get_status`, cross-tenant `audit/recent`, `idempotencyKey` payload mismatch, concurrent approval double-replay, stale `target_version` TOCTOU, runaway task hitting `maxToolUnits` |

Which card delivers each case (proposal):

- Card 2.3: 25 cases, being the 10 SQL/DB cases, the 10 injection/drift/size cases, and 5 gateway cases (extra Zod key, missing/invalid Bearer, wrong scope, `Mcp-Method` mismatch, cross-tenant `audit/recent`).
- Card 3.3: the remaining 5 (cross-tenant `task_get_status`, `idempotencyKey` mismatch, approval double-replay, stale `target_version`, runaway `maxToolUnits`).

## Scope and budget rules

- Installing dependencies needs an approved scope. Each card lists what it introduces; see the dependency list in `tasks/BACKLOG.md`.
- No deploy, no push to `main`, no account creation, and no spending without Overlord sign-off (`CLAUDE.md` section 4).
- Push and CI polling budgets are in `CLAUDE.md` section 9.

## Open questions

OP1 to OP10 are the same items as OQ1 to OQ10; text elsewhere uses the OPn spelling. Question text is in [`requirements.md`](requirements.md), Open questions. Rows marked RESOLVED or PARTLY RESOLVED record Overlord fix-round decisions; every other row is undecided. "Affects card" lists the cards that carry the item under "Blocked by (open points)" in the backlog. A resolved row lists the card that implements the decision.

| ID | Question (short) | Affects card | Status |
| --- | --- | --- | --- |
| OQ1 (= OP1) | Node version range | 1.1 | RESOLVED: `^22.24.0 \|\| ^24.24.0 \|\| >=26.15.0` |
| OQ2 (= OP2) | Shared OS user can read the approval token and secret | 2.2, 4.1 | PARTLY RESOLVED: boundary stated; residual risk remains (not a blocker) |
| OQ3 (= OP3) | `gatekeeper_app_rw` could bypass approval at the DB level | 1.2, 2.2 | TO CONFIRM |
| OQ4 (= OP4) | `gatekeeper_approver` grants | 1.2, 2.2 | PARTLY RESOLVED (may lock and update `tasks.status`; `api_tokens` read-only; audit-head grant open) |
| OQ5 (= OP5) | `EXPORT_CSV_DRYRUN` source, targets, generation time | 2.2, 3.1 | PARTLY RESOLVED (`read:db` required for export request and `result_summary`; source, target meaning, generation time open) |
| OQ6 (= OP6) | Runner process, trigger, `RECORD_FINDING` contents, step costs | 3.1, 3.2, 4.1 | TO CONFIRM |
| OQ7 (= OP7) | Meaning of "blocked" for injection cases | 2.3, 4.2 | TO CONFIRM |
| OQ8 (= OP8) | AST allowlist coverage of operators, casts, type names | 1.3, 2.2 | PARTLY RESOLVED (`reg*` casts rejected; operators and other casts and type names TO VERIFY) |
| OQ9 (= OP9) | Client compatibility with stateless 2026-07-28 | 1.3, 4.1 | TO VERIFY in Card 1.3 |
| OQ10 (= OP10) | Authentication and DB roles of `cancel`, `token:create`, `token:revoke`; audit row for the token commands | 2.1, 3.1 | PARTLY RESOLVED (token CLIs use `gatekeeper_token_admin`; `cancel` role and CLI authentication open) |
| OQ11 | Truncation at the `rows` byte cap | 2.2 | TO CONFIRM |
| OQ12 | Identical `task_enqueue` replay | 3.1 | TO CONFIRM |
| OQ13 | Target and task matching, accepted task states, rejection, expiry, calling token | 2.2, 3.1 | PARTLY RESOLVED (same tenant; task state at approval; terminal tasks refused) |
| OQ14 | stdio recheck and rate limit; audit `tokenId` of operator CLI rows | 2.1, 2.2, 3.1, 3.2 | PARTLY RESOLVED: variable names |
| OQ15 | Status and error codes | 2.1, 2.2, 2.3, 3.1 | PARTLY RESOLVED (`SQL_GUARD_REJECTED` and the ten `APPROVAL_` codes; wire mapping and other codes open) |
| OQ16 | Whether the stdout ban covers operator CLIs | 2.1 | TO CONFIRM |
| OQ17 | Meaning of "DB state unchanged" | 2.3, 3.3, 4.2 | TO CONFIRM |
| OQ18 | p95 measurement | 4.2 | TO CONFIRM |
| OQ19 | What `payload_hash` covers | 2.2 | TO CONFIRM |
| OQ20 | Source of the `approved_by` value | 2.2 | TO CONFIRM |
| OQ21 | Exact fields covered by the audit hash chain | 2.1 | TO CONFIRM |
| OQ22 | What a manifest digest mismatch does (fails startup, CI, or both) | 2.2, 3.3 | TO CONFIRM |
| OP11 | Full 30/30 evals arrive in Week 3, although the spec places evals in Weeks 1-2 | 2.3, 3.3 | TO CONFIRM |
| SD1 | `read:db` for query steps and their results | 3.1 | RESOLVED: `read:db` required |
| SD2 | stdio rate limiting | 2.1 | TO CONFIRM |
| SD3 | Audit of authenticated denials and refused approvals; bucket position | 2.1, 2.2 | TO CONFIRM (now also covers refused approvals) |
| SD4 | `PROPOSE_ACTION` relation to `task_request_action`; rejection command | 2.2, 3.1, 3.2, 4.1 | TO CONFIRM |
| SD5 | Task state transitions | 2.2, 3.1, 3.2 | PARTLY RESOLVED (terminal states named; other transitions open) |
| DB1 | Analytics tables, columns, `SELECT` allowlist, seed target database | 1.2, 2.2 | PARTLY RESOLVED (analytics shared across tenants, per-tenant isolation post-MVP; tables, columns, allowlist, seed target open) |
| DB2 | Owner or migration role | 1.2 | TO CONFIRM (four roles named; no owner or migration role) |
| DB3 | Tenant creation and its audit head row | 1.2, 2.1 | TO CONFIRM |
| DB4 | Approval statuses and stale version outcome | 1.2, 2.2 | TO CONFIRM |
| DB5 | Token bucket and pre-auth window algorithms | 2.1 | TO CONFIRM |
| DB6 | Path from `APPROVED` back to `RUNNING` | 2.2, 3.1, 3.2, 4.1 | TO CONFIRM |
