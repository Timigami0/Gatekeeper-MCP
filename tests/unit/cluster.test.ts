import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { startCluster } from '../integration/cluster.js';

const base = mkdtempSync(join(tmpdir(), 'gk-cluster-'));
afterEach(() => rmSync(join(base, 'new'), { recursive: true, force: true }));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('test cluster', () => {
  const options = { port: 55433, binDir: join(base, 'no-postgres-here') };

  it('is BLOCKED by an existing directory and leaves it alone', () => {
    writeFileSync(join(base, 'keep'), 'mine');
    expect(() => startCluster({ ...options, dir: base })).toThrow(/^BLOCKED: .*never reused or deleted/);
    expect(readFileSync(join(base, 'keep'), 'utf8')).toBe('mine');
  });

  it('is BLOCKED when PostgreSQL cannot start, and removes what it created', () => {
    const dir = join(base, 'new');
    expect(() => startCluster({ ...options, dir })).toThrow(/^BLOCKED: cannot start PostgreSQL 16/);
    expect(existsSync(dir)).toBe(false);
  });

  it('reports the server log when the server does not start', () => {
    // Stand-ins for the binaries. As root they run as the postgres user, which must reach them.
    const binDir = join(base, 'fake-bin');
    chmodSync(base, 0o755);
    mkdirSync(binDir);
    const fake = (name: string, script: string) =>
      writeFileSync(join(binDir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    fake('postgres', 'echo "postgres (PostgreSQL) 16.0"');
    fake('initdb', 'exit 0');
    // $4 is the file given to -l.
    fake('pg_ctl', '[ "$3" = -l ] || exit 1; echo "could not bind: Address already in use" > "$4"; exit 1');
    expect(() => startCluster({ ...options, binDir, dir: join(base, 'new') })).toThrow(
      /server log:\ncould not bind: Address already in use/,
    );
    expect(existsSync(join(base, 'new'))).toBe(false);
  });
});
