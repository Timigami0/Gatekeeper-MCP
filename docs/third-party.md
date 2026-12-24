# Third-party code and dependencies

Audit record required by `CLAUDE.md` section 6. Add every new dependency here before it is accepted.

Marks: **REUSE** (used unmodified as a package), **REFACTOR** (code adapted into this repository), **INSPIRATION** (ideas only), **EXCLUDE** (not to be used).

No third-party source code is copied into this repository.

## Direct dependencies

`pg` is a runtime dependency; all others are development dependencies. All are pinned exactly. License is the `license` field of the installed `package.json`, compared with the package's license file.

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

## Transitive dependencies

Counted over the 198 package entries of `package-lock.json`, which include the direct dependencies and optional platform builds that are not installed on every machine. For packages not installed here, the license is the one recorded in the lockfile.

The mark in a row applies to every package entry under that license.

| License | Entries | Class | Mark |
| --- | --- | --- | --- |
| MIT | 154 | Permissive | REUSE |
| Apache-2.0 | 15 | Permissive | REUSE |
| MPL-2.0 | 12 | **Weak copyleft, not permissive. Flagged.** | REUSE (proposal, see [Flagged: MPL-2.0](#flagged-mpl-20)) |
| ISC | 8 | Permissive | REUSE |
| BSD-2-Clause | 5 | Permissive | REUSE |
| BSD-3-Clause | 2 | Permissive | REUSE |
| BlueOak-1.0.0 | 2 | Permissive | REUSE |

### Flagged: MPL-2.0

- `lightningcss` 1.33.0 and its 11 platform packages (`lightningcss-*`).
- Path: `vitest` needs `vite` (peer dependency, installed by npm), and `vite` depends on `lightningcss`.
- Use: development only, unmodified, not distributed with the gateway. MPL-2.0 obligations are per file and apply when covered files are distributed, modified or not.
- Mark: REUSE (proposal, needs Overlord confirmation). Any distribution of `node_modules` or bundling of these files must revisit this.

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

## Install scripts

- `esbuild` 0.28.2 (via `tsx` and `vite`) has a `postinstall` script.
- `fsevents` 2.3.3 (optional, macOS only) has an install script.

## Not covered

License notices for code bundled inside published packages (for example in the `vite`, `vitest` and `typescript` distributions) were not reviewed file by file.
