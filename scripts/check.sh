#!/usr/bin/env bash
# Repository gate. Every step runs for real; the first failure exits non-zero.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

step() {
  printf '==> %s\n' "$1"
}

step 'lockfile drift'
# `npm ci --dry-run` changes nothing and catches added or changed dependencies,
# but not removed ones or a changed engines range, so the root entry is compared too.
node -e '
  const { readFileSync } = require("node:fs");
  const { isDeepStrictEqual } = require("node:util");
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  const manifest = read("package.json");
  const root = read("package-lock.json").packages[""];
  const fields = ["name", "version", "dependencies", "devDependencies",
    "optionalDependencies", "peerDependencies", "engines"];
  const drifted = fields.filter((field) => !isDeepStrictEqual(manifest[field], root[field]));
  if (drifted.length > 0) {
    process.stderr.write(`package-lock.json is out of sync: ${drifted.join(", ")}\n`);
    process.exit(1);
  }
'
npm ci --dry-run --ignore-scripts --no-audit --no-fund >/dev/null

step 'boundary grep'
# Line-based backstop for the eslint bans; eslint is the syntax-aware check.
# Usage: forbid <label> <extended regex> [the one file allowed to match]
forbid() {
  local label="$1" pattern="$2" allowed="${3:-}" hits status=0
  hits="$(grep -RnaE -e "$pattern" src)" || status=$?
  if ((status > 1)); then
    printf 'boundary grep failed: %s\n' "$label" >&2
    return 1
  fi
  if [[ -n "$allowed" ]]; then
    hits="$(awk -F: -v allowed="$allowed" '$1 != allowed' <<<"$hits")"
  fi
  if [[ -n "$hits" ]]; then
    printf 'forbidden in src/: %s\n%s\n' "$label" "$hits" >&2
    return 1
  fi
}
forbid 'console' '\bconsole\b'
forbid 'process.stdout' \
  'process[[:space:]]*(\?\.|\.)[[:space:]]*stdout|process[[:space:]]*(\?\.)?\[|\bstdout\b.*=[[:space:]]*process\b|node:process|["'\'']process["'\'']|/dev/stdout' \
  src/transports/stdio.ts
forbid 'child_process' '\bchild_process\b'
forbid 'eval' '\beval\b'
forbid 'Function constructor' '\bFunction[[:space:]]*(\(|\.(call|apply|bind)\b)'

step 'typecheck'
./node_modules/.bin/tsc --noEmit

step 'eslint'
./node_modules/.bin/eslint . --max-warnings 0

step 'unit tests'
./node_modules/.bin/vitest run --project unit

# Real PostgreSQL 16, never mocks. A server that cannot start fails the run (BLOCKED).
step 'integration tests'
./node_modules/.bin/vitest run --project integration

step 'npm audit'
npm audit --audit-level=high --include=dev

step 'all checks passed'
