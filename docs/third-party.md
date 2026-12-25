# Third-party code and dependencies

Audit record required by `CLAUDE.md` section 6. Add every new dependency here before it is accepted.

Marks: **REUSE** (used unmodified as a package), **REFACTOR** (code adapted into this repository), **INSPIRATION** (ideas only), **EXCLUDE** (not to be used).

No third-party source code is copied into this repository.

## Direct dependencies

`pg`, `libpg-query`, `zod`, `@modelcontextprotocol/server` and `@modelcontextprotocol/node` are runtime dependencies; all others are development dependencies. All are pinned exactly. License is the `license` field of the installed `package.json`, compared with the package's license file.

| Package | Version | License | Mark | Use |
| --- | --- | --- | --- | --- |
| `typescript` | 6.0.3 | Apache-2.0 | REUSE | Type check. Held below 6.1.0 for `typescript-eslint`. |
| `@types/node` | 22.20.8 | MIT | REUSE | Node type definitions. |
| `vitest` | 5.1.2 | MIT | REUSE | Test runner. |
| `eslint` | 10.17.0 | MIT | REUSE | Boundary and lint rules. |
| `typescript-eslint` | 8.77.0 | MIT | REUSE | TypeScript parser and rules for ESLint. |
| `tsx` | 4.23.16 | MIT | REUSE | Runs TypeScript entry points. |
| `pg` | 8.23.1 | MIT | REUSE | PostgreSQL driver (runtime). |
| `@types/pg` | 8.23.1 | MIT | REUSE | Type definitions for `pg`. |
| `@modelcontextprotocol/server` | 2.6.0 | Apache-2.0 (mixed, see [MCP licence file](#mcp-licence-file)) | REUSE | MCP server (runtime). |
| `@modelcontextprotocol/node` | 2.1.3 | Apache-2.0 (mixed, see below) | REUSE | `node:http` adapter (runtime). |
| `zod` | 4.6.7 | MIT | REUSE | Tool input schemas (runtime). |
| `libpg-query` | 16.8.3 | MIT | REUSE | PostgreSQL 16 parser as WASM, for the SQL guard (runtime). Its `LICENSE` is MIT; the WASM embeds `libpg_query` (PostgreSQL sources), whose notices are not shipped in the package and were not reviewed. |
| `@modelcontextprotocol/client` | 2.6.0 | Apache-2.0 (mixed, see below) | REUSE | Test client. |
| `@modelcontextprotocol/inspector` | 2.20.0 | `SEE LICENSE IN LICENSE` (mixed, see below) | REUSE | Inspector CLI smoke test. Development only. |

### MCP licence file

The `LICENSE` of `inspector`, `server`, `node`, `client` and `core` states a transition from MIT to Apache-2.0: new code and specification contributions are Apache-2.0; contributions whose authors have not consented to relicensing stay MIT; **documentation (excluding specifications) is CC-BY-4.0**. It contains the Apache-2.0 text, the MIT text and a CC-BY-4.0 pointer. Both code licences are permissive. CC-BY-4.0 requires attribution and applies to documentation only; **flagged**: revisit if any of their documentation is copied or redistributed.

## Transitive dependencies

Counted over the 313 package entries of `package-lock.json`, which include the direct dependencies and optional platform builds that are not installed on every machine. For packages not installed here, the license is the one recorded in the lockfile.

The mark in a row applies to every package entry under that license.

| License | Entries | Class | Mark |
| --- | --- | --- | --- |
| MIT | 254 | Permissive | REUSE |
| Apache-2.0 | 24 | Permissive | REUSE |
| MPL-2.0 | 12 | **Weak copyleft, not permissive. Flagged.** | REUSE (approved by the Overlord, see [Flagged: MPL-2.0](#flagged-mpl-20)) |
| ISC | 10 | Permissive | REUSE |
| BSD-2-Clause | 5 | Permissive | REUSE |
| BSD-3-Clause | 3 | Permissive | REUSE |
| BlueOak-1.0.0 | 3 | Permissive | REUSE |
| (MIT OR CC0-1.0) | 1 | Permissive (`type-fest`, via the Inspector) | REUSE |
| SEE LICENSE IN LICENSE | 1 | The Inspector itself, see [MCP licence file](#mcp-licence-file) | REUSE |

### Flagged: MPL-2.0

- `lightningcss` 1.33.0 and its 11 platform packages (`lightningcss-*`).
- Path: `vitest` needs `vite` (peer dependency, installed by npm), and `vite` depends on `lightningcss`.
- Use: development only, unmodified, not distributed with the gateway. MPL-2.0 obligations are per file and apply when covered files are distributed, modified or not.
- Mark: REUSE. **Approved by the Overlord** for development-only, unmodified use. Any distribution of `node_modules` or bundling of these files must revisit this.

### Added with `pg` and `@types/pg`

`@types/pg` adds no other package: its dependencies were already present or come with `pg`.

| Package | Version | License | Mark | Note |
| --- | --- | --- | --- | --- |
| `pg-cloudflare` | 1.4.1 | MIT | REUSE | Optional; for Cloudflare Workers only. |
| `pg-connection-string` | 2.14.1 | MIT | REUSE | |
| `pg-int8` | 1.0.1 | ISC | REUSE | |
| `pg-pool` | 3.14.0 | MIT | REUSE | |
| `pg-protocol` | 1.16.1 | MIT | REUSE | |
| `pg-types` | 2.2.0 | MIT | REUSE | Ships no license file. |
| `pgpass` | 1.0.5 | MIT | REUSE | Ships no license file. |
| `postgres-array` | 2.0.0 | MIT | REUSE | |
| `postgres-bytea` | 1.0.1 | MIT | REUSE | |
| `postgres-date` | 1.0.7 | MIT | REUSE | |
| `postgres-interval` | 1.2.0 | MIT | REUSE | |
| `split2` | 4.2.0 | ISC | REUSE | |
| `xtend` | 4.0.2 | MIT | REUSE | |

The optional peer dependency `pg-native` is not installed.

### Added with the MCP, parser and schema packages

115 entries were added, none removed or re-versioned. No new licence type is copyleft.

Runtime (all permissive, REUSE):

| Package | Version | License | Via |
| --- | --- | --- | --- |
| `@modelcontextprotocol/core` | 2.6.0 | Apache-2.0 (mixed, see above) | `server` |
| `@opentelemetry/api` | 1.9.1 | Apache-2.0 | `server` |
| `hono` | 4.13.28 | MIT | `node` |
| `@hono/node-server` | 2.1.13 | MIT | `node` |
| `@pgsql/types` | 16.1.2 | MIT | `libpg-query` |

Development: everything else added comes with `client` or the Inspector (which brings, among others, `react`, `ink`, `pino`, `undici`, `ajv` and the `@napi-rs/keyring` native builds). `yoga-layout` ships no license file (its `package.json` says MIT). `express` is not in the tree.

## Install scripts

- `esbuild` 0.28.2 (via `tsx` and `vite`) has a `postinstall` script.
- `fsevents` 2.3.3 (optional, macOS only) has an install script.
- `@modelcontextprotocol/inspector` 2.20.0 has a `postinstall` script (`scripts/install-clients.mjs`). Its header says it exits early when installed under `node_modules`. The packages here were installed with `--ignore-scripts`, and the CLI works without it.

## Not covered

License notices for code bundled inside published packages (for example in the `vite`, `vitest`, `typescript`, MCP SDK and Inspector distributions) were not reviewed file by file.
