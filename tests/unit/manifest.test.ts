import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildManifest, canonicalJson, manifestDigest } from '../../src/policy/manifest.js';

const lock = JSON.parse(readFileSync(new URL('../../manifest.lock.json', import.meta.url), 'utf8')) as unknown;

describe('mcp03_manifest_drift_detected', () => {
  it('matches manifest.lock.json', () => {
    expect(lock).toEqual({ algorithm: 'sha256', digest: manifestDigest(buildManifest()) });
  });

  it('is the SHA-256 of the canonical JSON', () => {
    const manifest = buildManifest();
    const expected = createHash('sha256').update(canonicalJson(manifest)).digest('hex');
    expect(manifestDigest(manifest)).toBe(expected);
  });

  it('ignores key order', () => {
    expect(canonicalJson({ b: [{ d: 1, c: 2 }], a: 3 })).toBe('{"a":3,"b":[{"c":2,"d":1}]}');
  });

  it('detects a one-word description change', () => {
    const changed = buildManifest();
    const tool = changed.tools.find(({ name }) => name === 'db_query_readonly')!;
    (tool as { description: string }).description = tool.description.replace('read-only', 'writable');
    expect(manifestDigest(changed)).not.toBe((lock as { digest: string }).digest);
  });
});
