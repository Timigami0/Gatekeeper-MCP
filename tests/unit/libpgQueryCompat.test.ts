/** What the pinned parser (PostgreSQL 16 grammar) produces for the shapes the guard reads. */
import { readFileSync } from 'node:fs';
import { loadModule, parse } from 'libpg-query';
import { beforeAll, describe, expect, it } from 'vitest';

beforeAll(async () => {
  await loadModule();
});

/** The tree without source positions. */
async function tree(sql: string) {
  const parsed = (await parse(sql)) as { version: number; stmts: { stmt: unknown }[] };
  return JSON.parse(
    JSON.stringify(parsed.stmts[0]!.stmt, (key, value: unknown) => (key === 'location' ? undefined : value)),
  ) as { SelectStmt: Record<string, unknown> };
}

const target = async (expression: string) => {
  const { SelectStmt } = await tree(`SELECT ${expression}`);
  return (SelectStmt['targetList'] as { ResTarget: { val: unknown } }[])[0]!.ResTarget.val;
};
const str = (sval: string) => ({ String: { sval } });

describe('libpg-query pin', () => {
  it('is an exact PostgreSQL 16 release', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies['libpg-query']).toBe('16.8.3');
    expect(((await parse('SELECT 1')) as { version: number }).version).toBe(160001);
  });

  it('records casts and type names', async () => {
    const cast = (names: string[], extra: object = {}) => ({
      TypeCast: {
        arg: { A_Const: { sval: { sval: 'x' } } },
        typeName: { names: names.map(str), typemod: -1, ...extra },
      },
    });
    expect(await target("'x'::regclass")).toEqual(cast(['regclass']));
    expect(await target("CAST('x' AS regclass)")).toEqual(cast(['regclass']));
    expect(await target("regclass 'x'")).toEqual(cast(['regclass']));
    expect(await target("'x'::pg_catalog.regclass")).toEqual(cast(['pg_catalog', 'regclass']));
    expect(await target("'x'::regclass[]")).toEqual(cast(['regclass'], { arrayBounds: [{ Integer: { ival: -1 } }] }));
    expect(await target("'x'::integer")).toEqual(cast(['pg_catalog', 'int4']));
    expect(await target("'x'::bigint")).toEqual(cast(['pg_catalog', 'int8']));
    expect(await target("'x'::boolean")).toEqual(cast(['pg_catalog', 'bool']));
    expect(await target("'x'::text")).toEqual(cast(['text']));
  });

  it('records operators', async () => {
    const operator = async (expression: string) => {
      const { A_Expr } = (await target(expression)) as { A_Expr: { kind: string; name: unknown[] } };
      return [A_Expr.kind, A_Expr.name];
    };
    expect(await operator('1 != 2')).toEqual(['AEXPR_OP', [str('<>')]]);
    expect(await operator("'a' NOT LIKE 'b'")).toEqual(['AEXPR_LIKE', [str('!~~')]]);
    expect(await operator("'a' ILIKE 'b'")).toEqual(['AEXPR_ILIKE', [str('~~*')]]);
    expect(await operator('1 NOT IN (2)')).toEqual(['AEXPR_IN', [str('<>')]]);
    expect(await operator('1 NOT BETWEEN 2 AND 3')).toEqual(['AEXPR_NOT_BETWEEN', [str('NOT BETWEEN')]]);
    expect(await operator('nullif(1, 2)')).toEqual(['AEXPR_NULLIF', [str('=')]]);
    expect(await operator('1 OPERATOR(pg_catalog.=) 2')).toEqual(['AEXPR_OP', [str('pg_catalog'), str('=')]]);
  });

  it('records which function forms the parser itself qualifies', async () => {
    const call = async (expression: string) => {
      const { FuncCall } = (await target(expression)) as { FuncCall: { funcname: unknown[]; funcformat: string } };
      return [FuncCall.funcname, FuncCall.funcformat];
    };
    expect(await call("trim('a')")).toEqual([[str('pg_catalog'), str('btrim')], 'COERCE_SQL_SYNTAX']);
    expect(await call('extract(year from now())')).toEqual([[str('pg_catalog'), str('extract')], 'COERCE_SQL_SYNTAX']);
    expect(await call("pg_catalog.extract('a', 'b')")).toEqual([
      [str('pg_catalog'), str('extract')],
      'COERCE_EXPLICIT_CALL',
    ]);
    expect(await call('lower(1)')).toEqual([[str('lower')], 'COERCE_EXPLICIT_CALL']);
  });

  it('records the statement-level shapes the guard depends on', async () => {
    const statement = async (sql: string) => Object.keys((await tree(sql)).SelectStmt);
    expect(await statement('SELECT 1 INTO x')).toContain('intoClause');
    expect(await statement('SELECT 1 FOR UPDATE')).toContain('lockingClause');
    expect((await tree('WITH RECURSIVE a AS (SELECT 1) SELECT 1')).SelectStmt['withClause']).toHaveProperty(
      'recursive',
      true,
    );
    expect(await target('current_user')).toEqual({ SQLValueFunction: { op: 'SVFOP_CURRENT_USER', typmod: -1 } });
    // Zero values are left out.
    expect(await target('$0')).toEqual({ ParamRef: {} });
  });

  it('reports statement boundaries in bytes', async () => {
    const parsed = (await parse("select 'é';  select 2")) as { stmts: Record<string, unknown>[] };
    expect(parsed.stmts.map(({ stmt_location, stmt_len }) => [stmt_location, stmt_len])).toEqual([
      [undefined, 11],
      [12, undefined],
    ]);
  });

  it.each([
    ['ANY_VALUE (PG16)', 'SELECT any_value(1)'],
    ['digit separators (PG16)', 'SELECT 1_000'],
    ['IS JSON (PG16)', "SELECT '{}' IS JSON"],
  ])('parses %s', async (_label, sql) => {
    await expect(parse(sql)).resolves.toBeDefined();
  });

  it.each([
    ['JSON_TABLE (PG17)', "SELECT * FROM JSON_TABLE('[]', '$' COLUMNS (a int))"],
    ['MERGE ... RETURNING (PG17)', 'MERGE INTO a USING b ON true WHEN MATCHED THEN DELETE RETURNING 1'],
  ])('refuses the newer %s', async (_label, sql) => {
    await expect(parse(sql)).rejects.toThrow('syntax error');
  });
});
