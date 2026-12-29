/**
 * The entrypoint script of deploy/compose.example.yaml, run with stand-ins for gosu and the
 * image's entrypoint. It shows where the address-space limit starts to apply and what is passed
 * on. It says nothing about the real image, which was not run.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const compose = readFileSync(fileURLToPath(new URL('../../deploy/compose.example.yaml', import.meta.url)), 'utf8');
const block = /entrypoint:\n {6}- bash\n {6}- -c\n {6}- \|\n((?: {8}.*\n)+) {6}- --\n/.exec(compose);

const dir = mkdtempSync(join(tmpdir(), 'gk-entry-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const put = (name: string, body: string) => {
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};
// `install -o postgres` needs root and that user, so it is a stand-in too.
put('install', 'echo "install: $*"');
put('gosu', 'echo "gosu as $1: address space $(ulimit -v)"; shift; exec "$@"');
put(
  'docker-entrypoint.sh',
  'echo "entrypoint: address space $(ulimit -v), password $POSTGRES_PASSWORD, file ${POSTGRES_PASSWORD_FILE-unset}"; echo "args: $*"; bash -c \'echo "child: address space $(ulimit -v)"\'',
);
writeFileSync(join(dir, 'password'), `not-a-real-password-${userInfo().uid}\n`);

const run = (passwordFile: string) =>
  spawnSync('bash', ['-c', block![1]!.replaceAll('$$', '$'), '--', 'postgres', '-c', 'max_connections=10'], {
    encoding: 'utf8',
    env: { PATH: `${dir}${delimiter}${process.env['PATH']}`, PGDATA: join(dir, 'data'), POSTGRES_PASSWORD_FILE: passwordFile },
  });

describe('deploy/compose.example.yaml entrypoint', () => {
  it('limits the address space after the change of user, not before', () => {
    expect(block).not.toBeNull();
    const result = run(join(dir, 'password'));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([
      `install: -d -o postgres -g postgres -m 0700 ${join(dir, 'data')}`,
      'gosu as postgres: address space unlimited',
      `entrypoint: address space 458752, password not-a-real-password-${userInfo().uid}, file unset`,
      'args: postgres -c max_connections=10',
      'child: address space 458752',
    ]);
  });

  it('stops when the password file cannot be read', () => {
    const result = run(join(dir, 'missing'));
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
  });
});
