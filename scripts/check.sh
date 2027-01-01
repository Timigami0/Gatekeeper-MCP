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

step 'secret scan'
# Tracked files only, as they are in the working tree. A hit prints the file, line and rule,
# never the match. Any error, including git not being usable here, fails the step.
node - <<'JS'
const { execFileSync } = require('node:child_process');
const { lstatSync, readFileSync, readlinkSync } = require('node:fs');

// A prefix that is distinctive on its own has no leading \b: a token glued to other text counts.
const rules = [
  ['private key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g],
  ['AWS access key', /(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['GitHub token', /(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g],
  ['Slack token', /xox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['Google API key', /AIza[0-9A-Za-z_-]{35}/g],
  ['npm token', /npm_[A-Za-z0-9]{36}/g],
  ['API secret key', /\b(?:sk-(?:[a-z]+-)?[A-Za-z0-9_-]{32,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})/g],
  ['JSON web token', /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  // The captured group, where there is one, is what an allowlist entry names.
  ['password in URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]*:(?!\$\{|<)([^\s/@"'`]+)@/gi],
  ['quoted credential', /(?:password|passwd|secret|token|api_?key|hmac_?key)["']?\s*[:=]\s*["'`]([^"'`\s$<{]{8,})["'`]/gi],
  ['assigned credential', /^\s*(?:export\s+|-\s+)?[A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|API_KEY|HMAC_KEY|PRIVATE_KEY)\s*[:=]\s*([^\s"'`$<{#][^\s#]{7,})\s*$/g],
];
// Unquoted values are looked for in configuration files; in code they are identifiers.
const skipped = (rule, file) => rule === 'assigned credential' && /\.[cm]?[jt]s$/.test(file);

// Invented values that tests need, each one exact and tied to its file.
const allowed = new Map([
  ['tests/integration/approval.test.ts', ['x', 'b']],
  ['tests/integration/migrations.test.ts', ['Zq7!wrong-admin-pw-91xK']],
  ['tests/unit/approverEnv.test.ts', ['short']],
  // The second is the label 'no password' followed by a URL without one.
  ['tests/unit/env.test.ts', ['p', 'postgres://gk_user@localhost/db']],
  ['tests/unit/logger.test.ts', ['p']],
]);

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
if (files.length === 0) throw new Error('secret scan: git lists no tracked file');

const findings = [];
for (const file of files) {
  // An environment file is refused by its name and never read.
  if (/(^|\/)\.env(\.|$)/.test(file) && !/(^|\/)\.env\.example$/.test(file)) {
    findings.push(`${file}: tracked environment file`);
    continue;
  }
  const text = lstatSync(file).isSymbolicLink() ? readlinkSync(file) : readFileSync(file, 'utf8');
  text.split('\n').forEach((line, index) => {
    for (const [rule, pattern] of rules) {
      if (skipped(rule, file)) continue;
      for (const match of line.matchAll(pattern)) {
        if (allowed.get(file)?.includes(match[1] ?? match[0])) continue;
        findings.push(`${file}:${index + 1}: ${rule}`);
      }
    }
  });
}
if (findings.length > 0) {
  process.stderr.write(`possible secrets in tracked files:\n${findings.join('\n')}\n`);
  process.exit(1);
}
JS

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

# The tool definitions must match the digest locked in manifest.lock.json (ADR-010). Naming the
# file makes the step fail if the test is gone.
step 'manifest drift'
./node_modules/.bin/vitest run --project unit tests/unit/manifest.test.ts

step 'unit tests'
./node_modules/.bin/vitest run --project unit

# Real PostgreSQL 16, never mocks. A server that cannot start fails the run (BLOCKED).
step 'integration tests'
./node_modules/.bin/vitest run --project integration

step 'npm audit'
npm audit --audit-level=high --include=dev

step 'all checks passed'
