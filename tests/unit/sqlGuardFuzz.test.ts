/** Seeded fuzz of the guard, with an independent re-check of everything it accepts. */
import { loadModule, parse } from 'libpg-query';
import { beforeAll, describe, expect, it } from 'vitest';
import { SqlGuardError, guardSql } from '../../src/policy/sqlGuard.js';
import { generator, mutator } from '../fixtures/sqlFuzz.js';

const GENERATED = 4000;
const MUTATED = 4000;
const TIME_LIMIT_MS = 60_000;
/** Far above what one call needs: this catches a hang, not slowness. */
const CALL_LIMIT_MS = 2000;

const TEXT_COLUMNS = ['name', 'region', 'notes', 'status', 'memo', 'subject', 'comment', 'annotation'];

/** Whether a text column's own value can come out of the expression. */
function yieldsText(value: unknown): boolean {
  const [type, body] = Object.entries(value as Node)[0]! as [string, Node];
  const any = (items: unknown) => ((items as unknown[] | undefined) ?? []).some(yieldsText);
  if (type === 'ColumnRef') {
    const last = (body['fields'] as { String?: { sval: string } }[]).at(-1)!;
    return TEXT_COLUMNS.includes(last.String!.sval);
  }
  if (type === 'CoalesceExpr') return any(body['args']);
  if (type === 'CaseExpr') {
    const branches = (body['args'] as { CaseWhen: { result: unknown } }[]).map((b) => b.CaseWhen.result);
    return any(branches) || any(body['defresult'] === undefined ? [] : [body['defresult']]);
  }
  if (type === 'FuncCall') {
    const name = (body['funcname'] as { String: { sval: string } }[])[0]!.String.sval;
    return name === 'lower' || name === 'upper';
  }
  return type === 'A_Expr' && body['kind'] === 'AEXPR_NULLIF' && yieldsText(body['lexpr']);
}

// Written out again on purpose: the check must not read the guard's own lists.
const COLUMN_COUNT: Record<string, number> = { customers: 5, orders: 6, support_metrics: 6, daily_revenue: 5 };

type Node = Record<string, unknown>;

/** Every `[key, value]` pair of the tree, parents before children. */
function* walk(value: unknown): Generator<[string, unknown]> {
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    yield [key, child];
    yield* walk(child);
  }
}

async function invariants(sql: string): Promise<void> {
  const tree = (await parse(sql.toWellFormed())) as { stmts: { stmt: { SelectStmt?: Node } }[] };
  expect(tree.stmts, sql).toHaveLength(1);
  const select = tree.stmts[0]!.stmt.SelectStmt!;
  expect(select, sql).toBeDefined();
  expect(select['op'], sql).toBe('SETOP_NONE');
  expect((select['fromClause'] as unknown[] | undefined)?.length ?? 0, sql).toBeLessThanOrEqual(1);

  const tables: string[] = [];
  const refnames = new Map<string, string>();
  let products = 0;
  for (const [key, value] of walk(select)) {
    const node = value as Node;
    expect(
      ['withClause', 'SelectStmt', 'SubLink', 'RangeSubselect', 'RangeFunction', 'valuesLists', 'RowExpr',
        'A_ArrayExpr', 'usingClause', 'isNatural', 'windowClause', 'lockingClause', 'intoClause'].includes(key),
      `${key} in ${sql}`,
    ).toBe(false);
    if (key === 'RangeVar') {
      const table = node['relname'] as string;
      expect([undefined, 'analytics'], sql).toContain(node['schemaname']);
      expect(Object.keys(COLUMN_COUNT), sql).toContain(table);
      tables.push(table);
      refnames.set((node['alias'] as { aliasname: string } | undefined)?.aliasname ?? table, table);
    }
    if (key === 'JoinExpr') {
      expect(['JOIN_INNER', 'JOIN_LEFT'], sql).toContain(node['jointype']);
      expect(node['quals'], sql).toBeDefined();
    }
    if (key === 'A_Expr') {
      const operator = (node['name'] as { String: { sval: string } }[])[0]!.String.sval;
      expect(['^', '||'], sql).not.toContain(operator);
      if (['*', '/', '%'].includes(operator)) products += 1;
    }
    // The value the server will read, however it was written. Its own rule, not the guard's.
    if (key === 'A_Const' && node['fval'] !== undefined) {
      const written = (node['fval'] as { fval: string }).fval;
      expect(written, sql).toMatch(/^-?[\d.]+$/);
      expect(written.replace(/[-.]/g, '').length, sql).toBeLessThanOrEqual(18);
    }
    if (key === 'TypeCast') {
      const type = (node['typeName'] as { names: { String: { sval: string } }[] }).names.at(-1)!.String.sval;
      expect(type, sql).not.toMatch(/^reg/);
      if (type === 'numeric') {
        for (const [inner, leaf] of walk(node['arg'])) {
          // A string constant or a parameter must not be what becomes numeric.
          expect(inner, sql).not.toBe('ParamRef');
          if (inner === 'A_Const') expect(leaf as Node, sql).not.toHaveProperty('sval');
          if (inner === 'ColumnRef') {
            const column = (leaf as { fields: { String?: { sval: string } }[] }).fields.at(-1)!.String!.sval;
            expect(['name', 'region', 'notes', 'status', 'memo', 'subject', 'comment', 'annotation'], sql).not.toContain(column);
          }
        }
      }
    }
  }
  for (const [key, value] of walk(select)) {
    if (key !== 'FuncCall') continue;
    const call = value as { funcname: { String: { sval: string } }[]; args?: unknown[] };
    if (['min', 'max'].includes(call.funcname[0]!.String.sval)) expect(yieldsText(call.args![0]), sql).toBe(false);
  }
  if (select['sortClause'] !== undefined) {
    for (const [key, value] of walk([select['targetList'], select['groupClause'], select['sortClause']])) {
      if (key !== 'funcname') continue;
      expect(['lower', 'upper'], sql).not.toContain((value as { String: { sval: string } }[])[0]!.String.sval);
    }
  }
  expect(tables.length, sql).toBeLessThanOrEqual(3);
  expect(new Set(tables).size, sql).toBe(tables.length);
  expect(refnames.size, sql).toBe(tables.length);
  expect(products, sql).toBeLessThanOrEqual(4);

  let columns = 0;
  for (const item of select['targetList'] as { ResTarget: { val: { ColumnRef?: { fields: Node[] } } } }[]) {
    const fields = item.ResTarget.val.ColumnRef?.fields;
    if (fields === undefined || !('A_Star' in fields.at(-1)!)) {
      columns += 1;
      continue;
    }
    const qualifier = fields.length > 1 ? (fields.at(-2)!['String'] as { sval: string }).sval : undefined;
    for (const [name, table] of refnames) {
      if (qualifier === undefined || qualifier === name) columns += COLUMN_COUNT[table]!;
    }
  }
  expect(columns, sql).toBeLessThanOrEqual(20);
  checkJoins(select, refnames, sql);
  checkSortedLimit(select, sql);
  expect(scalarCalls(select), sql).toBeLessThanOrEqual(8);
}

// Written out again, as above.
const KEY_PAIRS = [
  'customers.id=orders.customer_id',
  'customers.id=support_metrics.customer_id',
  'orders.customer_id=support_metrics.customer_id',
  'customers.region=daily_revenue.region',
];
const SCALAR_FUNCTIONS = ['lower', 'upper', 'length', 'date_trunc'];

type Ref = { fields: { String?: { sval: string } }[] };
const columnParts = (value: unknown): string[] | undefined => {
  const ref = (value as { ColumnRef?: Ref }).ColumnRef;
  return ref === undefined || ref.fields.length < 2 ? undefined : ref.fields.map((f) => f.String!.sval);
};
const literalLike = (value: unknown): boolean => {
  const node = value as { A_Const?: unknown; ParamRef?: unknown; TypeCast?: { arg: Node } };
  const inner = (node.TypeCast?.arg ?? node) as Node;
  return 'A_Const' in inner || 'ParamRef' in inner;
};
const conjunctsOf = (value: unknown): unknown[] => {
  const bool = (value as { BoolExpr?: { boolop: string; args: unknown[] } }).BoolExpr;
  return bool?.boolop === 'AND_EXPR' ? bool.args.flatMap(conjunctsOf) : [value];
};

/** Each ON clause: one equality on a declared key, and otherwise columns against literals. */
function checkJoins(select: Node, refnames: ReadonlyMap<string, string>, sql: string): void {
  for (const [key, value] of walk(select)) {
    if (key !== 'JoinExpr') continue;
    const join = value as { quals: unknown; rarg: { RangeVar: { relname: string; alias?: { aliasname: string } } } };
    const joined = join.rarg.RangeVar.alias?.aliasname ?? join.rarg.RangeVar.relname;
    const between = conjunctsOf(join.quals).filter((part) => {
      const expr = (part as { A_Expr?: { kind: string; name: { String: { sval: string } }[]; lexpr?: unknown; rexpr: unknown } })
        .A_Expr;
      if (expr?.kind !== 'AEXPR_OP' || !['=', '<>', '<', '>', '<=', '>='].includes(expr.name[0]!.String.sval)) return true;
      return !(
        (columnParts(expr.lexpr ?? {}) !== undefined && literalLike(expr.rexpr)) ||
        (columnParts(expr.rexpr) !== undefined && literalLike(expr.lexpr ?? {}))
      );
    });
    expect(between, sql).toHaveLength(1);
    const expr = (between[0] as { A_Expr: { name: { String: { sval: string } }[]; lexpr: unknown; rexpr: unknown } }).A_Expr;
    expect(expr.name[0]!.String.sval, sql).toBe('=');
    const sides = [expr.lexpr, expr.rexpr].map((side) => columnParts(side)!);
    expect(sides.filter((parts) => parts.at(-2) === joined), sql).toHaveLength(1);
    const pair = sides.map((parts) => `${refnames.get(parts.at(-2)!)!}.${parts.at(-1)!}`).sort();
    expect(KEY_PAIRS, sql).toContain(pair.join('='));
  }
}

/** With ORDER BY: LIMIT and OFFSET are integer literals, together at most 1000. */
function checkSortedLimit(select: Node, sql: string): void {
  if (select['sortClause'] === undefined) return;
  let rows = 0;
  for (const limit of [select['limitCount'], select['limitOffset']]) {
    if (limit === undefined) continue;
    const literal = (limit as { A_Const?: { ival?: { ival?: number } } }).A_Const;
    expect(literal?.ival, sql).toBeDefined();
    const count = literal!.ival!.ival ?? 0;
    expect(count, sql).toBeGreaterThanOrEqual(0);
    rows += count;
  }
  expect(rows, sql).toBeLessThanOrEqual(1000);
}

/** Scalar calls and casts to text, those in the left operand of BETWEEN twice. A lower bound. */
function scalarCalls(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  let calls = 0;
  for (const [key, child] of Object.entries(value as Node)) {
    const node = child as Node;
    if (key === 'FuncCall') {
      const name = (node['funcname'] as { String: { sval: string } }[])[0]!.String.sval;
      if (SCALAR_FUNCTIONS.includes(name)) calls += 1;
    }
    if (key === 'TypeCast') {
      const type = (node['typeName'] as { names: { String: { sval: string } }[] }).names.at(-1)!.String.sval;
      if (type === 'text') calls += 1;
    }
    if (key === 'A_Expr' && String(node['kind']).endsWith('BETWEEN')) calls += scalarCalls(node['lexpr']);
    calls += scalarCalls(child);
  }
  return calls;
}

/** The statement the server receives must be the one that was checked, byte offsets included. */
async function sameStatement(sql: string, wrapped: string): Promise<void> {
  const tree = async (text: string) => {
    const parsed = (await parse(text)) as { stmts: { stmt: { SelectStmt: Node } }[] };
    expect(parsed.stmts, text).toHaveLength(1);
    return parsed.stmts[0]!.stmt.SelectStmt;
  };
  const plain = (node: unknown) => JSON.stringify(node, (key, value: unknown) => (key === 'location' ? undefined : value));
  const outer = await tree(wrapped);
  const [inner] = outer['fromClause'] as { RangeSubselect: { subquery: { SelectStmt: Node } } }[];
  expect(plain(inner!.RangeSubselect.subquery.SelectStmt), sql).toBe(plain(await tree(sql.toWellFormed())));
}

/** The verdict, after checking that nothing but SqlGuardError comes out and that it repeats. */
async function verdict(sql: string, params: number): Promise<boolean> {
  const once = async () => {
    const started = performance.now();
    try {
      return await guardSql(sql, params, 50);
    } catch (error) {
      expect(error, sql).toBeInstanceOf(SqlGuardError);
      return 'refused';
    } finally {
      expect(performance.now() - started, sql).toBeLessThan(CALL_LIMIT_MS);
    }
  };
  const first = await once();
  expect(await once(), sql).toBe(first);
  if (first !== 'refused') await sameStatement(sql, first);
  return first !== 'refused';
}

beforeAll(async () => {
  await loadModule();
});

describe('sql guard fuzz', () => {
  it('refuses every injected construct and accepts only statements that keep the invariants', { timeout: TIME_LIMIT_MS }, async () => {
    const next = generator(1);
    const seen = new Set<string>();
    let good = 0;
    let accepted = 0;
    let acceptedWithComments = 0;
    for (let i = 0; i < GENERATED; i += 1) {
      const { sql, params, bad } = next();
      const ok = await verdict(sql, params);
      if (bad === undefined) good += 1;
      else {
        expect(ok, `${bad}: ${sql}`).toBe(false);
        seen.add(bad);
      }
      if (ok) {
        accepted += 1;
        if (sql.includes('*/') || sql.includes('-- 5')) acceptedWithComments += 1;
        await invariants(sql);
      }
    }
    console.info(
      `generated ${GENERATED}: ${accepted} accepted (${acceptedWithComments} with inserted comments), ` +
        `${GENERATED - good} with an injected construct`,
    );
    expect(acceptedWithComments).toBeGreaterThan(GENERATED * 0.1);
    // Not vacuous: a large share of the well-formed statements gets through.
    expect(accepted).toBeGreaterThan(GENERATED * 0.3);
    expect(seen.size).toBeGreaterThanOrEqual(18);
    for (const bad of ['large sorted limit', 'predicate in ON', 'undeclared join key']) expect([...seen]).toContain(bad);
  });

  it('keeps the invariants under random edits of valid statements', { timeout: TIME_LIMIT_MS }, async () => {
    const next = generator(2);
    const edit = mutator(3);
    let accepted = 0;
    for (let i = 0; i < MUTATED; i += 1) {
      const { sql, params } = next();
      const edited = i % 2 === 0 ? edit(sql) : edit(edit(sql));
      if (await verdict(edited, params)) {
        accepted += 1;
        await invariants(edited);
      }
    }
    console.info(`mutated ${MUTATED}: ${accepted} accepted`);
    // Most random edits are syntax errors; some still have to get through.
    expect(accepted).toBeGreaterThan(MUTATED * 0.02);
  });
});
