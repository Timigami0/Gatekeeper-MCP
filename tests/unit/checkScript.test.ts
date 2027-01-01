import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const dirs: string[] = [];

interface Fixture {
  lockDependencies?: Record<string, string>;
  fail?: 'ci' | 'audit';
  source?: Record<string, string>;
  failVitestProject?: string;
  /** Written after `git add`, so not tracked. */
  untracked?: Record<string, string>;
  /** False leaves the project outside any git repository. */
  git?: boolean;
}

/**
 * Runs the real check.sh in a throwaway project. npm and the three tools are
 * fakes, so nothing is installed and this test cannot recurse into Vitest.
 */
function runCheck(fixture: Fixture = {}) {
  const { lockDependencies, fail, source = {}, failVitestProject = 'none', untracked = {}, git = true } = fixture;
  const dir = mkdtempSync(join(tmpdir(), 'gk-check-'));
  dirs.push(dir);
  const put = (path: string, content: string, mode = 0o644) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    chmodSync(join(dir, path), mode);
  };
  const devDependencies = { tool: '1.0.0' };
  put('package.json', JSON.stringify({ name: 'x', version: '1.0.0', devDependencies }));
  put(
    'package-lock.json',
    JSON.stringify({
      packages: { '': { name: 'x', version: '1.0.0', devDependencies: lockDependencies ?? devDependencies } },
    }),
  );
  put('src/ok.ts', 'export const ok = true;\n');
  for (const [path, content] of Object.entries(source)) put(path, content);
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(join(ROOT, 'scripts/check.sh'), join(dir, 'scripts/check.sh'));
  for (const tool of ['tsc', 'eslint', 'vitest']) {
    put(`node_modules/.bin/${tool}`, `#!/usr/bin/env bash\necho "${tool} $*" >> "${dir}/tools.log"\n[[ "$*" != *"--project ${failVitestProject}"* ]]\n`, 0o755);
  }
  put(
    'fake-bin/npm',
    `#!/usr/bin/env bash
echo "$*" >> "${dir}/npm.log"
[[ "$1" != "${fail ?? 'never'}" ]] || { echo "fake npm $1 failure" >&2; exit 1; }
`,
    0o755,
  );
  // The secret scan reads what git tracks.
  if (git) {
    for (const args of [['init', '--quiet'], ['add', '--force', '--all']]) {
      expect(spawnSync('git', args, { cwd: dir }).status).toBe(0);
    }
  }
  for (const [path, content] of Object.entries(untracked)) put(path, content);
  const result = spawnSync('bash', [join(dir, 'scripts/check.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'fake-bin')}${delimiter}${process.env['PATH'] ?? ''}` },
  });
  const logged = (name: string): string[] => {
    const path = join(dir, name);
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
  };
  return { ...result, calls: logged('npm.log'), tools: logged('tools.log') };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('scripts/check.sh', () => {
  it('mcp04_ci_lockfile_and_npm_audit', () => {
    // Control: the same fixture passes when nothing is wrong, and both npm steps run.
    const clean = runCheck();
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.calls).toEqual([
      'ci --dry-run --ignore-scripts --no-audit --no-fund',
      'audit --audit-level=high --include=dev',
    ]);

    // Drift npm ci misses (a dependency left only in the lockfile).
    const stale = runCheck({ lockDependencies: { tool: '1.0.0', gone: '1.0.0' } });
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain('package-lock.json is out of sync: devDependencies');

    // Drift npm ci reports.
    const drift = runCheck({ fail: 'ci' });
    expect(drift.status).not.toBe(0);
    expect(drift.stderr).toContain('fake npm ci failure');

    const audit = runCheck({ fail: 'audit' });
    expect(audit.status).not.toBe(0);
    expect(audit.stderr).toContain('fake npm audit failure');
    expect(audit.stdout).not.toContain('all checks passed');
  });

  it('invokes tsc, eslint, and vitest', () => {
    const result = runCheck();
    expect(result.status, result.stderr).toBe(0);
    expect(result.tools).toEqual([
      'tsc --noEmit',
      'eslint . --max-warnings 0',
      'vitest run --project unit tests/unit/manifest.test.ts',
      'vitest run --project unit',
      'vitest run --project integration',
    ]);
  });

  it('fails when the integration tests fail', () => {
    const result = runCheck({ failVitestProject: 'integration' });
    expect(result.status).not.toBe(0);
    expect(result.tools.at(-1)).toBe('vitest run --project integration');
    expect(result.stdout).not.toContain('all checks passed');
    expect(result.calls).not.toContain('audit --audit-level=high --include=dev');
  });

  // Assembled here, so that this file holds nothing the scan would report.
  const filler = 'A1b2C3d4'.repeat(6);
  it.each([
    ['private key', 'a.pem', ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ')],
    ['AWS access key', 'a.txt', `AKIA${'ABCD'.repeat(4)}`],
    ['GitHub token', 'a.txt', `ghp_${filler}`],
    // Appended to a file that does not end with a newline.
    ['GitHub token', 'b.md', `# TitleMCPghp_${filler}`],
    ['Slack token', 'a.txt', `xoxb-${filler}`],
    ['Google API key', 'a.txt', `AIza${filler.slice(0, 35)}`],
    ['npm token', 'a.txt', `npm_${filler.slice(0, 36)}`],
    ['API secret key', 'a.txt', `sk-proj-${filler}`],
    ['JSON web token', 'a.txt', ['eyJhbGciOiJ9', 'eyJzdWIiOiJ9', filler].join('.')],
    ['password in URL', 'a.txt', `postgres://app:${filler}@db:5432/app`],
    ['quoted credential', 'a.ts', `const password = '${filler}';`],
    ['assigned credential', 'a.yml', `  POSTGRES_PASSWORD: ${filler}`],
  ])('secret scan refuses a tracked %s and does not print it', (rule, path, line) => {
    const result = runCheck({ source: { [path]: `first\n${line}\n` } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${path}:2: ${rule}`);
    expect(result.stdout + result.stderr).not.toContain(filler.slice(0, 16));
    expect(result.stdout + result.stderr).not.toContain(line);
    expect(result.tools).toEqual([]);
  });

  it('secret scan allows a listed value in its own file only', () => {
    const value = ['Zq7!wrong', 'admin-pw-91xK'].join('-');
    const line = `migrate({ PGPASSWORD: '${value}' });\n`;
    expect(runCheck({ source: { 'tests/integration/migrations.test.ts': line } }).status).toBe(0);
    expect(runCheck({ source: { 'tests/integration/other.test.ts': line } }).status).not.toBe(0);
  });

  it('secret scan refuses a tracked environment file by name, and allows the example', () => {
    const refused = runCheck({ source: { 'deploy/.env.local': 'A=1\n' } });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('deploy/.env.local: tracked environment file');
    expect(runCheck({ source: { '.env.example': 'A=\n' } }).status).toBe(0);
  });

  it('secret scan reads tracked files only, and fails outside a git repository', () => {
    expect(runCheck({ untracked: { 'notes.txt': `ghp_${filler}\n` } }).status).toBe(0);
    const outside = runCheck({ git: false });
    expect(outside.status).not.toBe(0);
    expect(outside.stdout).not.toContain('all checks passed');
    expect(outside.tools).toEqual([]);
  });

  it.each([
    ['console', 'console.log(1);'],
    ['process.stdout', 'process.stdout.write("x");'],
    ['process.stdout', 'const { stdout } = process;'],
    ['process.stdout', 'process["std" + "out"].write("x");'],
    ['child_process', 'import { exec } from "node:child_process";'],
    ['eval', 'eval("1");'],
    ['Function constructor', 'new Function("return 1");'],
  ])('boundary grep refuses %s: %s', (label, code) => {
    const result = runCheck({ source: { 'src/bad.ts': `${code}\n` } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`forbidden in src/: ${label}`);
  });

  it('boundary grep allows stdout only in src/transports/stdio.ts', () => {
    const write = 'process.stdout.write("x");\n';
    expect(runCheck({ source: { 'src/transports/stdio.ts': write } }).status).toBe(0);
    expect(runCheck({ source: { 'src/other/stdio.ts': write } }).status).not.toBe(0);
    // The operator CLIs are not exempt: they print to stderr.
    expect(runCheck({ source: { 'src/cli/approve.ts': write } }).status).not.toBe(0);
  });
});

describe('eslint boundary rules', () => {
  const eslint = new ESLint({ cwd: ROOT });
  const lint = async (code: string, filePath: string) => {
    const [result] = await eslint.lintText(`${code}\n`, { filePath: join(ROOT, filePath) });
    return (result?.messages ?? []).filter((message) =>
      /^no-(restricted-|eval|implied-eval|new-func)/.test(message.ruleId ?? ''),
    );
  };

  it.each([
    'console.log(1);',
    'console.info(1);',
    'console.debug(1);',
    'console.dir(1);',
    'console.table([]);',
    'console["log"](1);',
    'const { log } = console; log(1);',
    'globalThis.console.log(1);',
    'process.stdout.write("x");',
    'process["stdout"].write("x");',
    'const { stdout } = process; stdout.write("x");',
    'const p = process; p.stdout.write("x");',
    'globalThis.process.stdout.write("x");',
    'import { stdout } from "node:process"; stdout.write("x");',
    'import fs from "node:fs"; fs.writeSync(1, "x");',
    'import { exec } from "child_process"; exec("x");',
    'import * as cp from "node:child_process"; cp.exec("x");',
    'export * from "node:child_process";',
    'await import("node:child_process");',
    'const name = "child_process"; await import(name);',
    'require("child_process");',
    'import cp = require("node:child_process"); cp.exec("x");',
    'process.getBuiltinModule("child_process");',
    'eval("1");',
    '(0, eval)("1");',
    'new Function("return 1");',
    'Function("return 1");',
    'const F = Function; new F("return 1");',
    '// eslint-disable-next-line\neval("1");',
  ])('refuses in src/: %s', async (code) => {
    expect(await lint(code, 'src/bad.ts')).not.toHaveLength(0);
  });

  it('allows stderr and env access, and stdout only in the stdio transport', async () => {
    expect(await lint('process.stderr.write(process.env["A"] ?? "");', 'src/ok.ts')).toEqual([]);
    expect(await lint('process.stdout.write("x");', 'src/transports/stdio.ts')).toEqual([]);
    expect(await lint('eval("1");', 'src/transports/stdio.ts')).not.toHaveLength(0);
  });

  it('lets tests use child_process', async () => {
    expect(await lint('import { exec } from "node:child_process"; exec("x");', 'tests/a.ts')).toEqual([]);
  });
});
