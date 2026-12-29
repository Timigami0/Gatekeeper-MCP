/** Input schemas, the row and byte caps, and the stdio identity. No database. */
import { describe, expect, it, vi } from 'vitest';
import { ConfigError, loadStdioPrincipal } from '../../src/config/env.js';
import { dbListSchemaInput, dbQueryReadonlyInput } from '../../src/policy/schemas.js';
import { CELL_TRUNCATED, MAX_ROWS_BYTES, capRows } from '../../src/tools/rowCap.js';

describe('strict_schema_bounds', () => {
  const accepts = (value: unknown) => dbQueryReadonlyInput.safeParse(value).success;

  it('applies the defaults', () => {
    expect(dbQueryReadonlyInput.parse({ sql: 'SELECT 1' })).toEqual({ sql: 'SELECT 1', params: [], maxRows: 50 });
  });

  it('accepts each bound and refuses one past it', () => {
    const sql = 'x'.repeat(2000);
    const params = Array<number>(20).fill(1);
    expect(accepts({ sql, params, maxRows: 100 })).toBe(true);
    expect(accepts({ sql, maxRows: 1 })).toBe(true);
    expect(accepts({ sql: `${sql}x` })).toBe(false);
    expect(accepts({ sql: '' })).toBe(false);
    expect(accepts({ sql, params: [...params, 1] })).toBe(false);
    for (const maxRows of [0, 101, 1.5, '5']) expect(accepts({ sql, maxRows })).toBe(false);
  });

  it('refuses extra keys and non-primitive or imprecise params', () => {
    expect(accepts({ sql: 'x', tenantId: 'other' })).toBe(false);
    expect(dbListSchemaInput.safeParse({ extra: 1 }).success).toBe(false);
    for (const param of [{}, [1], Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, 'x'.repeat(2001)]) {
      expect(accepts({ sql: 'x', params: [param] })).toBe(false);
    }
    expect(accepts({ sql: 'x', params: ['a', 1, 1.5, true, null] })).toBe(true);
  });
});

describe('mcp10_byte_cap_enforced', () => {
  const size = (rows: unknown) => Buffer.byteLength(JSON.stringify(rows));

  it('counts exactly the bytes of the serialized rows array', () => {
    const capped = capRows([{ a: 'é' }, { a: 2 }], 10);
    expect(capped).toEqual({ rows: [{ a: 'é' }, { a: 2 }], rowCount: 2, truncated: false, bytesReturned: size(capped.rows) });
    expect(capRows([], 10).bytesReturned).toBe(2);
  });

  it('cuts at maxRows and says so', () => {
    expect(capRows([{ a: 1 }, { a: 2 }, { a: 3 }], 2)).toMatchObject({ rowCount: 2, truncated: true });
  });

  it('marks a cell over the cap and keeps the row', () => {
    const capped = capRows([{ id: 1, notes: '"'.repeat(70_000) }], 10);
    expect(capped.rows[0]).toEqual({ id: 1, notes: { marker: CELL_TRUNCATED, prefix: '"'.repeat(4096) } });
    expect(capped.truncated).toBe(true);
    expect(capped.bytesReturned).toBeLessThanOrEqual(MAX_ROWS_BYTES);
  });

  it('shrinks the largest cells of a row that is too big on its own', () => {
    const capped = capRows([{ a: 'a'.repeat(40_000), b: 'b'.repeat(50_000), c: 'c' }], 10);
    expect(capped.rows[0]).toMatchObject({ a: 'a'.repeat(40_000), b: { marker: CELL_TRUNCATED }, c: 'c' });
    expect(capped.bytesReturned).toBe(size(capped.rows));
  });

  it('serializes a wide oversized row once or twice per cell, not once per cut', () => {
    const columns = 1000;
    const row = Object.fromEntries(Array.from({ length: columns }, (_, i) => [`c${i}`, 'x'.repeat(5000)]));
    const stringify = vi.spyOn(JSON, 'stringify');
    let written = 0;
    try {
      const capped = capRows([row], 10);
      expect(capped.rowCount).toBe(0);
      for (const result of stringify.mock.results) written += (result.value as string).length;
    } finally {
      stringify.mockRestore();
    }
    // The row is 5 MB. Serializing it again for every one of the cuts would write gigabytes.
    expect(written).toBeLessThan(15_000_000);
  });

  it('tracks the size of a shrunk row exactly', () => {
    const row = { 'a"é': 'x'.repeat(30_000), b: 'é'.repeat(30_000), c: null, d: 12.5, e: true };
    const capped = capRows([row, row], 10);
    expect(capped.bytesReturned).toBe(size(capped.rows));
    expect(capped.rowCount).toBeGreaterThan(0);
  });

  it('drops rows that no longer fit', () => {
    const capped = capRows(Array.from({ length: 20 }, () => ({ a: 'é'.repeat(5000) })), 100);
    expect(capped.truncated).toBe(true);
    expect(capped.rowCount).toBeGreaterThan(0);
    expect(capped.rowCount).toBeLessThan(20);
    expect(capped.bytesReturned).toBe(size(capped.rows));
    expect(capped.bytesReturned).toBeLessThanOrEqual(MAX_ROWS_BYTES);
  });
});

describe('stdio identity fails closed', () => {
  const env = {
    NODE_ENV: 'development',
    GATEKEEPER_STDIO_TENANT_ID: '00000000-0000-4000-8000-000000000001',
    GATEKEEPER_STDIO_ACTOR_ID: 'operator',
    GATEKEEPER_STDIO_SCOPES: 'read:db,read:task',
  };

  it('reads the three variables', () => {
    const principal = loadStdioPrincipal(env);
    expect([principal.tenantId, principal.actorId, [...principal.scopes]]).toEqual([
      env.GATEKEEPER_STDIO_TENANT_ID,
      'operator',
      ['read:db', 'read:task'],
    ]);
  });

  it.each([
    ['GATEKEEPER_STDIO_TENANT_ID', [undefined, '', 'acme']],
    ['GATEKEEPER_STDIO_ACTOR_ID', [undefined, '', 'a b', 'x'.repeat(129)]],
    ['GATEKEEPER_STDIO_SCOPES', [undefined, '', 'admin', 'read:db,*', 'read:db, read:task', 'read:db,']],
  ])('refuses a missing or malformed %s, naming it without its value', (name, values) => {
    for (const value of values) {
      let caught: unknown;
      try {
        loadStdioPrincipal({ ...env, [name]: value });
      } catch (error) {
        caught = error;
      }
      expect(caught, String(value)).toBeInstanceOf(ConfigError);
      expect((caught as Error).message).toContain(name);
    }
  });
});
