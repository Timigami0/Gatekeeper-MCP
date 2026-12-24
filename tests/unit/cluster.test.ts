import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
});
