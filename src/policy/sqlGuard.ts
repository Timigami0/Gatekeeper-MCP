/**
 * Read-only SQL guard. The parse tree is checked against an allowlist of node types and
 * fields: anything not listed here is refused. Inside gatekeeper_analytics this is the only
 * control over catalog reads (ADR-001), so every doubt is a refusal.
 *
 * The parser is libpg-query for PostgreSQL 16. Its JSON omits default values (false, 0, "").
 */
import { loadModule, parse } from 'libpg-query';

export const SQL_GUARD_REJECTED = 'SQL_GUARD_REJECTED';

/** One code and one message for every refusal, so nothing about the reason reaches a caller. */
export class SqlGuardError extends Error {
  readonly code = SQL_GUARD_REJECTED;

  constructor() {
    super(SQL_GUARD_REJECTED);
    this.name = 'SqlGuardError';
  }
}

export const MAX_DEPTH = 64;
export const MAX_NODES = 2000;
/** FROM entries that are tables, CTE references or subqueries, over the whole statement. */
export const MAX_FROM_ITEMS = 12;
export const MAX_CTES = 8;
/** SELECTs over the whole statement: set operation arms, subqueries and CTE bodies included. */
export const MAX_SELECTS = 24;
/** Result columns of any SELECT, `*` counted as the columns it expands to. */
export const MAX_COLUMNS = 64;
/**
 * Bound on the expression tree PostgreSQL may build. The planner copies the expression of a
 * subquery or CTE column into every reference to it, and BETWEEN and IN copy their left
 * operand, so nesting them grows exponentially: a few hundred characters exhaust server
 * memory, and neither MATERIALIZED defaults nor statement_timeout prevent it.
 */
export const MAX_WEIGHT = 10_000;

export const TABLE_SCHEMA = 'analytics';
export const TABLE_COLUMNS: ReadonlyMap<string, readonly string[]> = new Map([
  ['customers', ['id', 'name', 'region', 'notes', 'signed_up']],
  ['orders', ['id', 'customer_id', 'status', 'amount_cents', 'memo', 'ordered_at']],
  ['support_metrics', ['id', 'customer_id', 'subject', 'comment', 'response_minutes', 'recorded_at']],
  ['daily_revenue', ['day', 'region', 'revenue_cents', 'order_count', 'annotation']],
]);
export const TABLES: readonly string[] = [...TABLE_COLUMNS.keys()];

/**
 * The names a qualified reference may end in. PostgreSQL reads `alias.name` as a call of
 * function `name` on the row when there is no such column, so other names are refused.
 */
const COLUMNS = new Set([...TABLE_COLUMNS.values()].flat());
/** Every table has these, although no table lists them. */
const SYSTEM_COLUMNS = new Set(['tableoid', 'ctid', 'xmin', 'xmax', 'cmin', 'cmax']);

const AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max', 'bool_and', 'bool_or', 'every']);
const SCALARS = new Set([
  'lower', 'upper', 'length', 'char_length', 'abs', 'round', 'ceil', 'floor', 'trunc',
  'date_trunc', 'date_part', 'substr', 'substring', 'strpos', 'btrim', 'ltrim', 'rtrim',
]);
/** pg_catalog forms the parser itself produces for SQL syntax such as TRIM and EXTRACT. */
const SYNTAX_FUNCTIONS = new Set(['extract', 'btrim', 'ltrim', 'rtrim', 'substring', 'position']);

/** Operators per expression kind. `||` is left out: repeated through CTEs it doubles values. */
const COMPARISONS = ['=', '<>', '<', '>', '<=', '>='];
const OPERATORS = new Map<string, ReadonlySet<string>>([
  ['AEXPR_OP', new Set([...COMPARISONS, '+', '-', '*', '/', '%'])],
  ['AEXPR_LIKE', new Set(['~~', '!~~'])],
  ['AEXPR_ILIKE', new Set(['~~*', '!~~*'])],
  ['AEXPR_IN', new Set(['=', '<>'])],
  ['AEXPR_BETWEEN', new Set(['BETWEEN'])],
  ['AEXPR_NOT_BETWEEN', new Set(['NOT BETWEEN'])],
  ['AEXPR_DISTINCT', new Set(['='])],
  ['AEXPR_NOT_DISTINCT', new Set(['='])],
  ['AEXPR_NULLIF', new Set(['='])],
]);

const TYPES = new Set([
  'text', 'int2', 'int4', 'int8', 'numeric', 'bool', 'date', 'timestamp', 'timestamptz', 'interval',
]);

type Node = Record<string, unknown>;

/** A relation that column references can see: its name and one weight per column. */
interface Range {
  readonly name: string;
  readonly columns: readonly number[];
}

interface Env {
  /** CTE name to column weights. */
  readonly ctes: ReadonlyMap<string, readonly number[]>;
  /** Visible here, outer queries included. */
  readonly ranges: readonly Range[];
}

interface Walk {
  readonly params: Set<number>;
  /** Names of tables, aliases and CTEs, and the column names written without a qualifier. */
  readonly rangeNames: Set<string>;
  readonly bareColumns: Set<string>;
  nodes: number;
  fromItems: number;
  ctes: number;
  selects: number;
  /** Sum of the expanded sizes of all expressions so far. */
  weight: number;
}

function refuse(): never {
  throw new SqlGuardError();
}

const must: (condition: unknown) => asserts condition = (condition) => {
  if (!condition) refuse();
};

function object(value: unknown): Node {
  must(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Node;
}

function list(value: unknown): unknown[] {
  must(Array.isArray(value));
  return value;
}

function text(value: unknown): string {
  must(typeof value === 'string');
  return value;
}

/** The node's fields, after refusing any field not named. */
function fields(value: unknown, allowed: readonly string[]): Node {
  const node = object(value);
  for (const key of Object.keys(node)) must(allowed.includes(key));
  return node;
}

/** Splits the parser's `{ TypeName: {...} }` wrapper. */
function tagged(value: unknown): [string, unknown] {
  const entries = Object.entries(object(value));
  must(entries.length === 1);
  return entries[0]!;
}

/** A list of `{ String: { sval } }` nodes. */
function names(value: unknown): string[] {
  return list(value).map((item) => {
    const [type, body] = tagged(item);
    must(type === 'String');
    return text(fields(body, ['sval']).sval);
  });
}

function flag(value: unknown): void {
  must(value === undefined || typeof value === 'boolean');
}

function oneOf(value: unknown, ...allowed: (string | undefined)[]): void {
  must(allowed.includes(value as string | undefined));
}

function enter(walk: Walk, depth: number): number {
  walk.nodes += 1;
  must(walk.nodes <= MAX_NODES && depth < MAX_DEPTH);
  return depth + 1;
}

const bounded = (weight: number): number => {
  must(weight <= MAX_WEIGHT);
  return weight;
};
const sum = (weights: readonly number[]): number => weights.reduce((total, weight) => total + weight, 0);

/** The heaviest column in sight: what any reference here may stand for. */
function heaviest(ranges: readonly Range[]): number {
  let most = 1;
  for (const { columns } of ranges) for (const weight of columns) most = Math.max(most, weight);
  return most;
}

function expressions(value: unknown, env: Env, walk: Walk, depth: number): number[] {
  return list(value).map((item) => expression(item, env, walk, depth));
}

/** Absent is fine; present must be a valid expression. */
function optional(value: unknown, env: Env, walk: Walk, depth: number): number {
  return value === undefined ? 0 : expression(value, env, walk, depth);
}

/** Checks a node and returns the size of the tree it can expand to. */
type Check = (body: unknown, env: Env, walk: Walk, depth: number) => number;

/** The names of a column reference. `star` means it ends in `*`, which is not in the names. */
function columnParts(body: unknown): { names: string[]; star: boolean } {
  const parts = list(fields(body, ['fields', 'location']).fields);
  must(parts.length >= 1 && parts.length <= 3);
  const last = tagged(parts.at(-1));
  const star = last[0] === 'A_Star';
  if (star) fields(last[1], []);
  const qualified = names(star ? parts.slice(0, -1) : parts);
  if (qualified.length === 3) must(qualified[0] === TABLE_SCHEMA);
  if (parts.length === 3) must(TABLES.includes(text(qualified[1])));
  if (!star && parts.length > 1) must(COLUMNS.has(qualified.at(-1)!));
  return { names: qualified, star };
}

function columnRef(body: unknown, env: Env, walk: Walk): number {
  const { names: parts, star } = columnParts(body);
  // Outside a select list `t.*` is the whole row as one value, and rows nested in rows
  // grow exponentially.
  must(!star);
  must(!SYSTEM_COLUMNS.has(parts.at(-1)!));
  if (parts.length === 1) walk.bareColumns.add(parts[0]!);
  return heaviest(env.ranges);
}

/** The columns a select list `*` stands for. */
function starColumns(parts: readonly string[], own: readonly number[], env: Env): readonly number[] {
  if (parts.length === 0) return own;
  const matches = env.ranges.filter((range) => range.name === parts.at(-1));
  must(matches.length > 0);
  return matches.reduce<readonly number[]>(
    (most, range) => (range.columns.length > most.length ? range.columns : most),
    [],
  );
}

function constant(body: unknown): number {
  const node = fields(body, ['ival', 'fval', 'sval', 'boolval', 'isnull', 'location']);
  if (node.ival !== undefined) fields(node.ival, ['ival']);
  if (node.fval !== undefined) fields(node.fval, ['fval']);
  if (node.sval !== undefined) fields(node.sval, ['sval']);
  if (node.boolval !== undefined) fields(node.boolval, ['boolval']);
  flag(node.isnull);
  return 1;
}

const isIntegerConstant = (value: unknown): boolean => {
  const [type, body] = tagged(value);
  return type === 'A_Const' && object(body).ival !== undefined;
};

const typeCast: Check = (body, env, walk, depth) => {
  const node = fields(body, ['arg', 'typeName', 'location']);
  const type = fields(node.typeName, ['names', 'typemod', 'location']);
  must(type.typemod === -1);
  const parts = names(type.names);
  if (parts.length === 2) must(parts[0] === 'pg_catalog');
  else must(parts.length === 1);
  // Also refuses every reg* type, which would look objects up in the catalog.
  must(TYPES.has(parts.at(-1)!));
  return 1 + expression(node.arg, env, walk, depth);
};

const funcCall: Check = (body, env, walk, depth) => {
  const node = fields(body, [
    'funcname', 'args', 'agg_star', 'agg_distinct', 'agg_filter', 'agg_order', 'funcformat', 'location',
  ]);
  const parts = names(node.funcname);
  let name: string;
  if (parts.length === 1) {
    oneOf(node.funcformat, 'COERCE_EXPLICIT_CALL');
    name = parts[0]!;
    must(AGGREGATES.has(name) || SCALARS.has(name));
  } else {
    must(parts.length === 2 && parts[0] === 'pg_catalog');
    oneOf(node.funcformat, 'COERCE_SQL_SYNTAX');
    name = parts[1]!;
    must(SYNTAX_FUNCTIONS.has(name));
  }
  // substring is also a regular expression match, unless its arguments after the first are
  // positions. Only integer literals prove that before the server resolves the types.
  if (name === 'substring') {
    const args = list(node.args);
    must(args.length >= 2 && args.length <= 3 && args.slice(1).every(isIntegerConstant));
  }
  flag(node.agg_star);
  flag(node.agg_distinct);
  if (node.agg_star !== undefined) must(name === 'count');
  if (node.agg_distinct !== undefined || node.agg_filter !== undefined || node.agg_order !== undefined) {
    must(AGGREGATES.has(name));
  }
  let weight = 1;
  if (node.args !== undefined) weight += sum(expressions(node.args, env, walk, depth));
  weight += optional(node.agg_filter, env, walk, depth);
  if (node.agg_order !== undefined) weight += sum(sortClause(node.agg_order, env, walk, depth));
  return weight;
};

const aExpr: Check = (body, env, walk, depth) => {
  const node = fields(body, ['kind', 'name', 'lexpr', 'rexpr', 'location']);
  const kind = text(node.kind);
  const operators = OPERATORS.get(kind);
  const name = names(node.name);
  must(operators !== undefined && name.length === 1 && operators.has(name[0]!));
  // Only + and - may stand in front of a single operand.
  if (node.lexpr === undefined) {
    must(kind === 'AEXPR_OP' && (name[0] === '+' || name[0] === '-'));
    return 1 + expression(node.rexpr, env, walk, depth);
  }
  const left = expression(node.lexpr, env, walk, depth);
  const right = expression(node.rexpr, env, walk, depth);
  // The left operand is repeated: once per bound, or once per list item.
  let copies = 1;
  if (kind === 'AEXPR_BETWEEN' || kind === 'AEXPR_NOT_BETWEEN') copies = 2;
  if (kind === 'AEXPR_IN') {
    const [type, items] = tagged(node.rexpr);
    must(type === 'List');
    copies = list(object(items).items).length;
  }
  return 1 + copies * left + right;
};

const subLink: Check = (body, env, walk, depth) => {
  const node = fields(body, ['subLinkType', 'testexpr', 'operName', 'subselect', 'location']);
  oneOf(node.subLinkType, 'EXISTS_SUBLINK', 'EXPR_SUBLINK', 'ANY_SUBLINK');
  if (node.operName !== undefined) {
    const name = names(node.operName);
    must(node.subLinkType === 'ANY_SUBLINK' && name.length === 1 && name[0] === '=');
  }
  const test = optional(node.testexpr, env, walk, depth);
  // A column holding a subquery is copied with the whole subquery in it.
  const before = walk.weight;
  subquery(node.subselect, env, walk, depth);
  return 1 + test + (walk.weight - before);
};

const EXPRESSIONS = new Map<string, Check>([
  ['ColumnRef', (body, env, walk) => columnRef(body, env, walk)],
  ['A_Const', (body) => constant(body)],
  [
    'ParamRef',
    (body, _env, walk) => {
      const { number } = fields(body, ['number', 'location']);
      must(typeof number === 'number' && Number.isInteger(number) && number >= 1);
      walk.params.add(number);
      return 1;
    },
  ],
  ['TypeCast', typeCast],
  ['FuncCall', funcCall],
  ['A_Expr', aExpr],
  ['SubLink', subLink],
  [
    'List',
    (body, env, walk, depth) => 1 + sum(expressions(fields(body, ['items']).items, env, walk, depth)),
  ],
  [
    'BoolExpr',
    (body, env, walk, depth) => {
      const node = fields(body, ['boolop', 'args', 'location']);
      oneOf(node.boolop, 'AND_EXPR', 'OR_EXPR', 'NOT_EXPR');
      return 1 + sum(expressions(node.args, env, walk, depth));
    },
  ],
  [
    'NullTest',
    (body, env, walk, depth) => {
      const node = fields(body, ['arg', 'nulltesttype', 'location']);
      oneOf(node.nulltesttype, 'IS_NULL', 'IS_NOT_NULL');
      return 1 + expression(node.arg, env, walk, depth);
    },
  ],
  [
    'BooleanTest',
    (body, env, walk, depth) => {
      const node = fields(body, ['arg', 'booltesttype', 'location']);
      oneOf(
        node.booltesttype,
        'IS_TRUE', 'IS_NOT_TRUE', 'IS_FALSE', 'IS_NOT_FALSE', 'IS_UNKNOWN', 'IS_NOT_UNKNOWN',
      );
      return 1 + expression(node.arg, env, walk, depth);
    },
  ],
  [
    'CoalesceExpr',
    (body, env, walk, depth) => 1 + sum(expressions(fields(body, ['args', 'location']).args, env, walk, depth)),
  ],
  [
    'MinMaxExpr',
    (body, env, walk, depth) => {
      const node = fields(body, ['op', 'args', 'location']);
      oneOf(node.op, 'IS_GREATEST', 'IS_LEAST');
      return 1 + sum(expressions(node.args, env, walk, depth));
    },
  ],
  [
    'CaseExpr',
    (body, env, walk, depth) => {
      const node = fields(body, ['arg', 'args', 'defresult', 'location']);
      let weight = 1 + optional(node.arg, env, walk, depth);
      for (const item of list(node.args)) {
        const [type, when] = tagged(item);
        must(type === 'CaseWhen');
        const branch = fields(when, ['expr', 'result', 'location']);
        weight += expression(branch.expr, env, walk, depth) + expression(branch.result, env, walk, depth);
      }
      return weight + optional(node.defresult, env, walk, depth);
    },
  ],
]);

function expression(value: unknown, env: Env, walk: Walk, depth: number): number {
  const [type, body] = tagged(value);
  const check = EXPRESSIONS.get(type);
  must(check);
  return bounded(check(body, env, walk, enter(walk, depth)));
}

/** `outputs` are select list names that a bare ORDER BY entry means before any column. */
function sortClause(
  value: unknown,
  env: Env,
  walk: Walk,
  depth: number,
  outputs: ReadonlySet<string> = new Set(),
): number[] {
  return list(value).map((item) => {
    const [type, body] = tagged(item);
    must(type === 'SortBy');
    const node = fields(body, ['node', 'sortby_dir', 'sortby_nulls', 'location']);
    oneOf(node.sortby_dir, 'SORTBY_DEFAULT', 'SORTBY_ASC', 'SORTBY_DESC');
    oneOf(node.sortby_nulls, 'SORTBY_NULLS_DEFAULT', 'SORTBY_NULLS_FIRST', 'SORTBY_NULLS_LAST');
    const [sorted, ref] = tagged(node.node);
    if (sorted === 'ColumnRef') {
      const { names: parts, star } = columnParts(ref);
      // An output column, such as `AS xmin`, not the system column of that name.
      if (!star && parts.length === 1 && outputs.has(parts[0]!)) return heaviest(env.ranges);
    }
    return expression(node.node, env, walk, depth);
  });
}

function alias(value: unknown, walk: Walk): string {
  const node = fields(value, ['aliasname', 'colnames']);
  const name = text(node.aliasname);
  walk.rangeNames.add(name);
  if (node.colnames !== undefined) names(node.colnames);
  return name;
}

/** Counts an expression that stands on its own towards the size of the whole tree. */
function keep(walk: Walk, weight: number): void {
  walk.weight = bounded(walk.weight + weight);
}

interface FromItem {
  /** What an unqualified `*` expands to. */
  readonly columns: readonly number[];
  /** What references can name. */
  readonly ranges: readonly Range[];
}

/** A relation is an allowlisted table or, when unqualified, a CTE that is in scope here. */
function rangeVar(body: unknown, env: Env, walk: Walk): FromItem {
  const node = fields(body, ['schemaname', 'relname', 'inh', 'relpersistence', 'alias', 'location']);
  const name = text(node.relname);
  flag(node.inh);
  oneOf(node.relpersistence, 'p');
  walk.rangeNames.add(name);
  const refname = node.alias === undefined ? name : alias(node.alias, walk);
  let columns = node.schemaname === undefined ? env.ctes.get(name) : undefined;
  if (columns === undefined) {
    oneOf(node.schemaname, undefined, TABLE_SCHEMA);
    const table = TABLE_COLUMNS.get(name);
    must(table);
    columns = table.map(() => 1);
  }
  return { columns, ranges: [{ name: refname, columns }] };
}

function fromItem(value: unknown, env: Env, walk: Walk, depth: number): FromItem {
  const [type, body] = tagged(value);
  const inner = enter(walk, depth);
  if (type === 'JoinExpr') {
    const node = fields(body, ['jointype', 'larg', 'rarg', 'usingClause', 'quals', 'alias']);
    oneOf(node.jointype, 'JOIN_INNER', 'JOIN_LEFT', 'JOIN_RIGHT', 'JOIN_FULL');
    const left = fromItem(node.larg, env, walk, inner);
    // The right side may be LATERAL and refer to the left one.
    const right = fromItem(node.rarg, { ...env, ranges: [...env.ranges, ...left.ranges] }, walk, inner);
    const columns = [...left.columns, ...right.columns];
    let ranges = [...left.ranges, ...right.ranges];
    if (node.usingClause !== undefined) {
      for (const name of names(node.usingClause)) must(!SYSTEM_COLUMNS.has(name));
      // A merged column of an outer join is an expression over both sides.
      ranges.push({ name: '', columns: [bounded(heaviest(left.ranges) + heaviest(right.ranges))] });
    }
    if (node.alias !== undefined) ranges = [...ranges, { name: alias(node.alias, walk), columns }];
    keep(walk, optional(node.quals, { ...env, ranges: [...env.ranges, ...ranges] }, walk, inner));
    return { columns, ranges };
  }

  walk.fromItems += 1;
  must(walk.fromItems <= MAX_FROM_ITEMS);
  if (type === 'RangeVar') return rangeVar(body, env, walk);
  must(type === 'RangeSubselect');
  const node = fields(body, ['lateral', 'subquery', 'alias']);
  flag(node.lateral);
  const name = node.alias === undefined ? '' : alias(node.alias, walk);
  const columns = subquery(node.subquery, env, walk, inner);
  return { columns, ranges: [{ name, columns }] };
}

function subquery(value: unknown, env: Env, walk: Walk, depth: number): number[] {
  const [type, body] = tagged(value);
  must(type === 'SelectStmt');
  return selectStmt(body, env, walk, depth);
}

/**
 * Returns what the statement body sees. Without RECURSIVE, a CTE body sees only the CTEs
 * before it: its own name there means the real relation, and is checked as one.
 */
function withClause(value: unknown, outer: Env, walk: Walk, depth: number): Env {
  // `recursive` is not an allowed field, so WITH RECURSIVE is refused.
  const node = fields(value, ['ctes', 'location']);
  let env = outer;
  for (const item of list(node.ctes)) {
    walk.ctes += 1;
    must(walk.ctes <= MAX_CTES);
    const [type, body] = tagged(item);
    must(type === 'CommonTableExpr');
    const cte = fields(body, ['ctename', 'aliascolnames', 'ctematerialized', 'ctequery', 'location']);
    const name = text(cte.ctename);
    walk.rangeNames.add(name);
    if (cte.aliascolnames !== undefined) names(cte.aliascolnames);
    // NOT MATERIALIZED (CTEMaterializeNever) would copy the CTE into every reference.
    oneOf(cte.ctematerialized, 'CTEMaterializeDefault', 'CTEMaterializeAlways');
    const columns = subquery(cte.ctequery, env, walk, depth);
    env = { ...env, ctes: new Map([...env.ctes, [name, columns]]) };
  }
  return env;
}

/** Checks a SELECT and returns one weight per result column. */
function selectStmt(value: unknown, outer: Env, walk: Walk, depth: number): number[] {
  const inner = enter(walk, depth);
  walk.selects += 1;
  must(walk.selects <= MAX_SELECTS);
  // Absent by design: intoClause, lockingClause, valuesLists, windowClause.
  const node = fields(value, [
    'distinctClause', 'targetList', 'fromClause', 'whereClause', 'groupClause', 'havingClause',
    'sortClause', 'limitOffset', 'limitCount', 'limitOption', 'withClause', 'op', 'all', 'larg', 'rarg',
  ]);
  const scoped = node.withClause === undefined ? outer : withClause(node.withClause, outer, walk, inner);
  oneOf(node.limitOption, 'LIMIT_OPTION_DEFAULT', 'LIMIT_OPTION_COUNT');
  flag(node.all);

  let output: number[] = [];
  let env = scoped;
  if (node.op === 'SETOP_NONE') {
    must(node.larg === undefined && node.rarg === undefined);
    const own: number[] = [];
    if (node.fromClause !== undefined) {
      for (const item of list(node.fromClause)) {
        const from = fromItem(item, env, walk, inner);
        own.push(...from.columns);
        env = { ...env, ranges: [...env.ranges, ...from.ranges] };
      }
    }
    if (node.targetList !== undefined) {
      for (const item of list(node.targetList)) {
        const [type, body] = tagged(item);
        must(type === 'ResTarget');
        const target = fields(body, ['name', 'val', 'location']);
        if (target.name !== undefined) text(target.name);
        const [valueType, ref] = tagged(target.val);
        const star = valueType === 'ColumnRef' ? columnParts(ref) : undefined;
        if (star?.star) {
          const columns = starColumns(star.names, own, env);
          output.push(...columns);
          keep(walk, sum(columns));
        } else {
          const weight = expression(target.val, env, walk, inner);
          output.push(weight);
          keep(walk, weight);
        }
        must(output.length <= MAX_COLUMNS);
      }
    }
  } else {
    oneOf(node.op, 'SETOP_UNION', 'SETOP_INTERSECT', 'SETOP_EXCEPT');
    const left = selectStmt(node.larg, scoped, walk, inner);
    const right = selectStmt(node.rarg, scoped, walk, inner);
    output = left.map((weight, index) => Math.max(weight, right[index] ?? 1));
    // ORDER BY and LIMIT of a set operation see its result columns.
    env = { ...scoped, ranges: [...scoped.ranges, { name: '', columns: output }] };
  }

  if (node.distinctClause !== undefined) {
    for (const item of list(node.distinctClause)) {
      // Plain DISTINCT is a single empty node; DISTINCT ON holds expressions.
      if (Object.keys(object(item)).length > 0) keep(walk, expression(item, env, walk, inner));
    }
  }
  keep(walk, optional(node.whereClause, env, walk, inner));
  if (node.groupClause !== undefined) keep(walk, sum(expressions(node.groupClause, env, walk, inner)));
  keep(walk, optional(node.havingClause, env, walk, inner));
  if (node.sortClause !== undefined) {
    const aliases = new Set(
      list(node.targetList ?? []).flatMap((item) => {
        const { name } = object(tagged(item)[1]);
        return typeof name === 'string' ? [name] : [];
      }),
    );
    keep(walk, sum(sortClause(node.sortClause, env, walk, inner, aliases)));
  }
  keep(walk, optional(node.limitOffset, env, walk, inner));
  keep(walk, optional(node.limitCount, env, walk, inner));
  return output;
}

/**
 * Checks one statement and returns it wrapped so that at most `cap + 1` rows come back.
 * Every failure, a parse error included, is a SqlGuardError.
 */
export async function guardSql(sql: string, paramCount: number, cap: number): Promise<string> {
  try {
    must(Number.isSafeInteger(cap) && cap >= 1 && cap < Number.MAX_SAFE_INTEGER);
    // The parser and the server must see the same bytes.
    const source = sql.toWellFormed();
    await loadModule();
    const tree = fields(await parse(source), ['version', 'stmts']);
    const statements = list(tree.stmts);
    must(statements.length === 1);
    const raw = fields(statements[0], ['stmt', 'stmt_location', 'stmt_len']);
    const walk: Walk = {
      params: new Set(),
      rangeNames: new Set(),
      bareColumns: new Set(),
      nodes: 0,
      fromItems: 0,
      ctes: 0,
      selects: 0,
      weight: 0,
    };
    subquery(raw.stmt, { ctes: new Map(), ranges: [] }, walk, 0);
    // A bare name that is also a table or alias would mean its whole row.
    for (const name of walk.bareColumns) must(!walk.rangeNames.has(name));

    // Exactly $1..$N, matching the number of values.
    must(walk.params.size === paramCount);
    for (let n = 1; n <= paramCount; n += 1) must(walk.params.has(n));

    // The statement's own bytes, without a terminating semicolon and what follows it. The
    // newline ends a trailing `--` comment before the closing bracket.
    const start = typeof raw.stmt_location === 'number' ? raw.stmt_location : 0;
    const end = typeof raw.stmt_len === 'number' ? start + raw.stmt_len : undefined;
    const statement = Buffer.from(source, 'utf8').subarray(start, end).toString('utf8');
    return `SELECT * FROM (\n${statement}\n) AS gk_guarded LIMIT ${cap + 1}`;
  } catch {
    throw new SqlGuardError();
  }
}
