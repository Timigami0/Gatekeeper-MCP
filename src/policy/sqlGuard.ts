/**
 * Read-only SQL guard. The parse tree is checked against an allowlist of node types and
 * fields: anything not listed here is refused. Inside gatekeeper_analytics this is the only
 * control over catalog reads (ADR-001), so every doubt is a refusal.
 *
 * The accepted language is deliberately small: one flat SELECT over at most three allowlisted
 * tables, joined on declared keys. PostgreSQL has no per-backend memory limit and does not
 * interrupt every operator, so the guard does not try to predict the cost of a wider language.
 * It refuses the memory shapes that are known; what the planner does beyond them is contained
 * by running gatekeeper_analytics under its own memory limit (deploy/).
 *
 * Every expression gets a kind. Only `int` and `num` reach arithmetic, sum() and avg(), and
 * they come from nothing but integer columns, short numeric literals, count(), length(),
 * casts to an integer type and arithmetic on those. A string, a parameter or a text column
 * never becomes numeric, so no wide number can reach an operator.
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

/** Expression and ORDER BY / GROUP BY nodes in the statement. */
export const MAX_NODES = 300;
/** Nesting of one expression. A chain of AND or OR counts as one level. */
export const MAX_DEPTH = 16;
/** Result columns, `*` counted as the columns it expands to. Also GROUP BY and ORDER BY entries. */
export const MAX_COLUMNS = 20;
/** So at most MAX_JOINS + 1 tables. */
export const MAX_JOINS = 2;
export const MAX_IN_ITEMS = 50;
/** Arguments of coalesce, and branches of CASE. */
export const MAX_ARGS = 8;
/** Digits of a numeric literal. */
export const MAX_NUMBER_DIGITS = 18;
export const MAX_STRING_CHARS = 256;
/** `*`, `/` and `%` in the statement. */
export const MAX_PRODUCT_OPERATORS = 4;
/** `+` and `-` in the statement. */
export const MAX_SUM_OPERATORS = 10;
/** LIKE does not check for interrupts: its cost per row is pattern length times text length. */
export const MAX_LIKE_PATTERN_CHARS = 32;
export const MAX_LIKE_OPERATORS = 2;
/** lower, upper, length, date_trunc and casts to or from text, each of which may copy a whole cell. */
export const MAX_SCALAR_CALLS = 8;
/** Each DISTINCT aggregate has a sort of its own, of up to work_mem. */
export const MAX_AGGREGATE_CALLS = 10;
/**
 * LIMIT plus OFFSET of a statement with ORDER BY. A sort under a LIMIT keeps that many rows in
 * memory whatever work_mem is, so both must also be literals. Without either of them the outer
 * LIMIT of the wrapper bounds the sort.
 */
export const MAX_SORTED_ROWS = 1000;

export const TABLE_SCHEMA = 'analytics';

/** What an expression is, as far as the guard needs to know. `unknown` is a string or parameter. */
export type Kind = 'int' | 'num' | 'text' | 'time' | 'interval' | 'bool' | 'unknown' | 'null';

const table = (columns: Record<string, Kind>): ReadonlyMap<string, Kind> => new Map(Object.entries(columns));

export const TABLE_KINDS: ReadonlyMap<string, ReadonlyMap<string, Kind>> = new Map([
  ['customers', table({ id: 'int', name: 'text', region: 'text', notes: 'text', signed_up: 'time' })],
  [
    'orders',
    table({ id: 'int', customer_id: 'int', status: 'text', amount_cents: 'int', memo: 'text', ordered_at: 'time' }),
  ],
  [
    'support_metrics',
    table({
      id: 'int', customer_id: 'int', subject: 'text', comment: 'text', response_minutes: 'int', recorded_at: 'time',
    }),
  ],
  [
    'daily_revenue',
    table({ day: 'time', region: 'text', revenue_cents: 'int', order_count: 'int', annotation: 'text' }),
  ],
]);
export const TABLE_COLUMNS: ReadonlyMap<string, readonly string[]> = new Map(
  [...TABLE_KINDS].map(([name, columns]) => [name, [...columns.keys()]]),
);
export const TABLES: readonly string[] = [...TABLE_KINDS.keys()];
/** The column pairs two tables may be joined on. */
export const JOIN_KEYS: readonly (readonly [string, string])[] = [
  ['orders.customer_id', 'customers.id'],
  ['support_metrics.customer_id', 'customers.id'],
  ['orders.customer_id', 'support_metrics.customer_id'],
  ['customers.region', 'daily_revenue.region'],
];

/** GROUP BY resolves a bare name to a system column before it looks at output names. */
const SYSTEM_COLUMNS = new Set(['tableoid', 'ctid', 'xmin', 'xmax', 'cmin', 'cmax']);
const AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max']);
const DATE_UNITS = new Set(['year', 'quarter', 'month', 'week', 'day', 'hour', 'minute', 'second']);
const COMPARISONS = new Set(['=', '<>', '<', '>', '<=', '>=']);

/** Each allowed cast target: its kind, and the kinds that may be cast to it. */
const ANY_SOURCE: readonly Kind[] = ['int', 'num', 'text', 'time', 'interval', 'bool', 'unknown', 'null'];
const INT_CAST: [Kind, readonly Kind[]] = ['int', ['int', 'num', 'text', 'bool', 'unknown', 'null']];
const TIME_CAST: [Kind, readonly Kind[]] = ['time', ['time', 'text', 'unknown', 'null']];
const CASTS = new Map<string, [Kind, readonly Kind[]]>([
  ['int2', INT_CAST],
  ['int4', INT_CAST],
  ['int8', INT_CAST],
  // Never from text or unknown: that is how a number of 100,000 digits is written.
  ['numeric', ['num', ['int', 'num', 'null']]],
  ['text', ['text', ANY_SOURCE]],
  ['bool', ['bool', ['bool', 'int', 'text', 'unknown', 'null']]],
  ['date', TIME_CAST],
  ['timestamp', TIME_CAST],
  ['timestamptz', TIME_CAST],
  ['interval', ['interval', ['interval', 'unknown', 'null']]],
]);

type Node = Record<string, unknown>;

interface Range {
  readonly table: string;
  readonly aliased: boolean;
  readonly columns: ReadonlyMap<string, Kind>;
}

interface Walk {
  /** The tables of the FROM clause by the name that refers to them. */
  readonly ranges: Map<string, Range>;
  readonly params: Set<number>;
  nodes: number;
  products: number;
  sums: number;
  likes: number;
  calls: number;
  aggregates: number;
}

interface Context {
  readonly walk: Walk;
  readonly depth: number;
  /** Inside an operand of IN or BETWEEN. */
  readonly inRange: boolean;
  /** A result column, GROUP BY or ORDER BY entry of a statement with ORDER BY: rows being sorted hold it. */
  readonly sorted: boolean;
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

/** A value that is not computed from a row: a literal or parameter, at most one cast around it. */
function isSimpleValue(value: unknown): boolean {
  let [type, body] = tagged(value);
  if (type === 'TypeCast') [type, body] = tagged(object(body).arg);
  return type === 'A_Const' || type === 'ParamRef';
}

/** The kind of a value that is one of several, such as a coalesce argument or a CASE result. */
function unify(kinds: readonly Kind[]): Kind {
  const known = kinds.filter((kind) => kind !== 'null');
  if (known.length === 0) return 'null';
  // PostgreSQL resolves a list of nothing but untyped values as text.
  if (known.every((kind) => kind === 'unknown')) return 'text';
  if (known.every((kind) => kind === 'int' || kind === 'num')) return known.includes('num') ? 'num' : 'int';
  if (known.every((kind) => kind === 'text' || kind === 'unknown')) return 'text';
  // Anything else, above all an untyped value beside a number, would coerce it.
  must(known.every((kind) => kind === known[0]));
  return known[0]!;
}

const isNumber = (kind: Kind): boolean => kind === 'int' || kind === 'num' || kind === 'null';

/**
 * The value the parser produced for a numeric literal that is not a 32-bit integer: plain
 * decimal, no exponent, digit separator or base prefix. The source text is never read again:
 * a second lexer would disagree with the parser about signs and comments. Hexadecimal and
 * separator forms that fit 32 bits arrive as plain integers, which is harmless.
 */
const PLAIN_DECIMAL = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;

function constant(body: unknown): Kind {
  const node = fields(body, ['ival', 'fval', 'sval', 'boolval', 'isnull', 'location']);
  flag(node.isnull);
  if (node.isnull) return 'null';
  if (node.boolval !== undefined) {
    fields(node.boolval, ['boolval']);
    return 'bool';
  }
  if (node.sval !== undefined) {
    must(text(fields(node.sval, ['sval']).sval ?? '').length <= MAX_STRING_CHARS);
    return 'unknown';
  }
  if (node.ival !== undefined) {
    fields(node.ival, ['ival']);
    return 'int';
  }
  const value = text(fields(node.fval, ['fval']).fval);
  must(PLAIN_DECIMAL.test(value) && value.replace(/\D/g, '').length <= MAX_NUMBER_DIGITS);
  return 'num';
}

interface Reference {
  readonly parts: string[];
  /** It ends in `*`, which is not in the parts. */
  readonly star: boolean;
}

function reference(body: unknown): Reference {
  const items = list(fields(body, ['fields', 'location']).fields);
  must(items.length >= 1 && items.length <= 3);
  const last = tagged(items.at(-1));
  const star = last[0] === 'A_Star';
  if (star) fields(last[1], []);
  return { parts: names(star ? items.slice(0, -1) : items), star };
}

/** The table a qualifier names: `alias`, `table`, or `analytics.table` when not aliased. */
function rangeOf(qualifier: readonly string[], walk: Walk): Range {
  const range = walk.ranges.get(qualifier.at(-1)!);
  must(range !== undefined);
  if (qualifier.length === 2) must(qualifier[0] === TABLE_SCHEMA && !range.aliased);
  return range;
}

/**
 * A column must be a real column of a table in FROM. That leaves no way to name a whole row,
 * a system column, or a function in `row.function` form.
 */
function column({ parts, star }: Reference, walk: Walk): Kind {
  must(!star);
  const name = parts.at(-1)!;
  if (parts.length > 1) {
    const kind = rangeOf(parts.slice(0, -1), walk).columns.get(name);
    must(kind !== undefined);
    return kind;
  }
  const kinds = [...walk.ranges.values()].flatMap((range) => range.columns.get(name) ?? []);
  must(kinds.length > 0 && kinds.every((kind) => kind === kinds[0]));
  return kinds[0]!;
}

type Check = (body: unknown, context: Context) => Kind;

function expression(value: unknown, context: Context): Kind {
  const [type, body] = tagged(value);
  const check = EXPRESSIONS.get(type);
  must(check);
  const { walk } = context;
  walk.nodes += 1;
  must(walk.nodes <= MAX_NODES && context.depth < MAX_DEPTH);
  return check(body, { ...context, depth: context.depth + 1 });
}

const expressions = (value: unknown, context: Context): Kind[] =>
  list(value).map((item) => expression(item, context));

function countScalarCall(walk: Walk): void {
  walk.calls += 1;
  must(walk.calls <= MAX_SCALAR_CALLS);
}

const typeCast: Check = (body, context) => {
  const node = fields(body, ['arg', 'typeName', 'location']);
  const type = fields(node.typeName, ['names', 'typemod', 'location']);
  must(type.typemod === -1);
  const parts = names(type.names);
  if (parts.length === 2) must(parts[0] === 'pg_catalog');
  else must(parts.length === 1);
  // Also refuses every reg* type, which would look objects up in the catalog.
  const target = CASTS.get(parts.at(-1)!);
  must(target !== undefined);
  const [kind, sources] = target;
  const source = expression(node.arg, context);
  must(sources.includes(source));
  // Reading a text value as another type copies it. Columns are never `unknown`, and a
  // literal or parameter is short.
  if (kind === 'text' || source === 'text') countScalarCall(context.walk);
  return kind;
};

const funcCall: Check = (body, context) => {
  const node = fields(body, [
    'funcname', 'args', 'agg_star', 'agg_distinct', 'agg_filter', 'funcformat', 'location',
  ]);
  const parts = names(node.funcname);
  must(parts.length === 1);
  // Refuses the forms the parser builds from SQL syntax, such as TRIM and LIKE ... ESCAPE.
  oneOf(node.funcformat, 'COERCE_EXPLICIT_CALL');
  const name = parts[0]!;
  flag(node.agg_star);
  flag(node.agg_distinct);
  if (node.agg_star !== undefined) must(name === 'count' && node.args === undefined);
  const args = node.args === undefined ? [] : list(node.args);

  if (AGGREGATES.has(name)) {
    context.walk.aggregates += 1;
    must(context.walk.aggregates <= MAX_AGGREGATE_CALLS);
    must(args.length === (node.agg_star ? 0 : 1));
    if (node.agg_filter !== undefined) expression(node.agg_filter, context);
    const kinds = expressions(args, context);
    if (name === 'count') return 'int';
    const kind = kinds[0]!;
    if (name === 'sum' || name === 'avg') {
      must(kind === 'int' || kind === 'num');
      return 'num';
    }
    // Not text: a hash aggregate checks work_mem only when it creates a group, and a text
    // minimum or maximum grows afterwards, to the number of groups times the cell size.
    must(kind === 'int' || kind === 'num' || kind === 'time');
    return kind;
  }

  must(node.agg_distinct === undefined && node.agg_filter === undefined);
  countScalarCall(context.walk);
  if (name === 'date_trunc') {
    must(args.length === 2);
    const [type, unit] = tagged(args[0]);
    must(type === 'A_Const');
    must(DATE_UNITS.has(text(object(object(unit).sval).sval)));
    const kinds = expressions(args, context);
    must(kinds[1] === 'time');
    return 'time';
  }
  must(name === 'lower' || name === 'upper' || name === 'length');
  // Under the outer LIMIT, ORDER BY can keep its top rows in memory without regard to
  // work_mem, and these build a new copy of a cell for every row held. A stored value is held
  // as a short pointer. A GROUP BY expression reaches the sort even when it is not selected.
  must(name === 'length' || !context.sorted);
  must(args.length === 1);
  const kind = expression(args[0], context);
  must(kind === 'text' || kind === 'unknown' || kind === 'null');
  return name === 'length' ? 'int' : 'text';
};

function arithmetic(operator: string, left: Kind, right: Kind, walk: Walk): Kind {
  if (operator === '+' || operator === '-') {
    walk.sums += 1;
    must(walk.sums <= MAX_SUM_OPERATORS);
    if (left === 'time') {
      if (right === 'interval' || right === 'int') return 'time';
      // A difference of two points in time. Calling it an interval keeps it out of * and /.
      must(operator === '-' && right === 'time');
      return 'interval';
    }
  } else {
    must(operator === '*' || operator === '/' || operator === '%');
    walk.products += 1;
    must(walk.products <= MAX_PRODUCT_OPERATORS);
  }
  must(isNumber(left) && isNumber(right));
  // With no typed operand PostgreSQL picks double precision, as for -NULL.
  must(left !== 'null' || right !== 'null');
  return left === 'num' || right === 'num' ? 'num' : 'int';
}

/** `x [NOT] IN (...)` and `x [NOT] BETWEEN a AND b`. */
function membership(node: Node, isList: boolean, context: Context): Kind {
  // BETWEEN copies its left operand, so nested ones double it at every level.
  must(!context.inRange);
  const inside = { ...context, inRange: true };
  const [type, body] = tagged(node.rexpr);
  must(type === 'List');
  const items = list(fields(body, ['items']).items);
  if (isList) {
    must(items.length <= MAX_IN_ITEMS);
    // An item computed from a row would repeat the left operand for each such item.
    must(items.every(isSimpleValue));
  } else {
    must(items.length === 2);
  }
  const { walk } = context;
  const before = walk.calls;
  expression(node.lexpr, inside);
  // BETWEEN evaluates its left operand twice, so the calls inside it count twice.
  if (!isList) {
    walk.calls += walk.calls - before;
    must(walk.calls <= MAX_SCALAR_CALLS);
  }
  expressions(items, inside);
  return 'bool';
}

function like(node: Node, context: Context): Kind {
  const { walk } = context;
  walk.likes += 1;
  must(!context.inRange && walk.likes <= MAX_LIKE_OPERATORS);
  // A literal, so that its length is known here. A parameter's value is not.
  const [type, pattern] = tagged(node.rexpr);
  must(type === 'A_Const');
  must(text(object(object(pattern).sval).sval ?? '').length <= MAX_LIKE_PATTERN_CHARS);
  const left = expression(node.lexpr, context);
  must(left === 'text' || left === 'unknown');
  expression(node.rexpr, context);
  return 'bool';
}

const aExpr: Check = (body, context) => {
  const node = fields(body, ['kind', 'name', 'lexpr', 'rexpr', 'location']);
  const name = names(node.name);
  must(name.length === 1);
  const operator = name[0]!;
  switch (node.kind) {
    case 'AEXPR_OP': {
      if (node.lexpr === undefined) {
        must(operator === '+' || operator === '-');
        const operand = expression(node.rexpr, context);
        return arithmetic(operator, operand, operand, context.walk);
      }
      const left = expression(node.lexpr, context);
      const right = expression(node.rexpr, context);
      return COMPARISONS.has(operator) ? 'bool' : arithmetic(operator, left, right, context.walk);
    }
    case 'AEXPR_NULLIF': {
      must(operator === '=');
      return unify([expression(node.lexpr, context), expression(node.rexpr, context)]);
    }
    case 'AEXPR_IN':
      must(operator === '=' || operator === '<>');
      return membership(node, true, context);
    case 'AEXPR_BETWEEN':
    case 'AEXPR_NOT_BETWEEN':
      must(operator === 'BETWEEN' || operator === 'NOT BETWEEN');
      return membership(node, false, context);
    case 'AEXPR_LIKE':
      must(operator === '~~' || operator === '!~~');
      return like(node, context);
    case 'AEXPR_ILIKE':
      must(operator === '~~*' || operator === '!~~*');
      return like(node, context);
    default:
      return refuse();
  }
};

/** Every expression node that is accepted. There is no subquery, row or array among them. */
const EXPRESSIONS = new Map<string, Check>([
  ['ColumnRef', (body, { walk }) => column(reference(body), walk)],
  ['A_Const', (body) => constant(body)],
  [
    'ParamRef',
    (body, { walk }) => {
      const { number } = fields(body, ['number', 'location']);
      must(typeof number === 'number' && Number.isInteger(number) && number >= 1);
      walk.params.add(number);
      return 'unknown';
    },
  ],
  ['TypeCast', typeCast],
  ['FuncCall', funcCall],
  ['A_Expr', aExpr],
  [
    'BoolExpr',
    (body, context) => {
      const node = fields(body, ['boolop', 'args', 'location']);
      oneOf(node.boolop, 'AND_EXPR', 'OR_EXPR', 'NOT_EXPR');
      expressions(node.args, context);
      return 'bool';
    },
  ],
  [
    'NullTest',
    (body, context) => {
      const node = fields(body, ['arg', 'nulltesttype', 'location']);
      oneOf(node.nulltesttype, 'IS_NULL', 'IS_NOT_NULL');
      expression(node.arg, context);
      return 'bool';
    },
  ],
  [
    'CoalesceExpr',
    (body, context) => {
      const args = list(fields(body, ['args', 'location']).args);
      must(args.length <= MAX_ARGS);
      return unify(expressions(args, context));
    },
  ],
  [
    'CaseExpr',
    (body, context) => {
      // Only the searched form: `arg`, the operand of `CASE x WHEN`, is not an allowed field.
      const node = fields(body, ['args', 'defresult', 'location']);
      const branches = list(node.args);
      must(branches.length <= MAX_ARGS);
      const results = branches.map((item) => {
        const [type, when] = tagged(item);
        must(type === 'CaseWhen');
        const branch = fields(when, ['expr', 'result', 'location']);
        expression(branch.expr, context);
        return expression(branch.result, context);
      });
      if (node.defresult !== undefined) results.push(expression(node.defresult, context));
      return unify(results);
    },
  ],
]);

/** Adds one allowlisted table to the FROM clause. No table and no name may appear twice. */
function addTable(value: unknown, walk: Walk): string {
  const [type, body] = tagged(value);
  must(type === 'RangeVar');
  const node = fields(body, ['schemaname', 'relname', 'inh', 'relpersistence', 'alias', 'location']);
  oneOf(node.schemaname, undefined, TABLE_SCHEMA);
  oneOf(node.relpersistence, 'p');
  flag(node.inh);
  const relname = text(node.relname);
  const columns = TABLE_KINDS.get(relname);
  must(columns !== undefined);
  const aliased = node.alias !== undefined;
  // Column alias lists are refused: `colnames` is not an allowed field.
  const name = aliased ? text(fields(node.alias, ['aliasname']).aliasname) : relname;
  must(name === relname || !TABLES.includes(name));
  for (const [other, range] of walk.ranges) must(other !== name && range.table !== relname);
  walk.ranges.set(name, { table: relname, aliased, columns });
  return name;
}

/** The top-level AND operands of an expression. */
function conjuncts(value: unknown): unknown[] {
  const [type, body] = tagged(value);
  if (type !== 'BoolExpr' || object(body).boolop !== 'AND_EXPR') return [value];
  return list(object(body).args).flatMap(conjuncts);
}

/** The parts of a comparison, or undefined for anything else. */
function comparison(value: unknown): { operator: string; sides: [unknown, unknown] } | undefined {
  const [type, body] = tagged(value);
  if (type !== 'A_Expr') return undefined;
  const node = object(body);
  if (node.kind !== 'AEXPR_OP' || node.lexpr === undefined) return undefined;
  const operator = names(node.name).join('.');
  return COMPARISONS.has(operator) ? { operator, sides: [node.lexpr, node.rexpr] } : undefined;
}

/** A column written with its table or alias, or undefined for anything else. */
function qualified(value: unknown): string[] | undefined {
  const [type, body] = tagged(value);
  if (type !== 'ColumnRef') return undefined;
  const { parts, star } = reference(body);
  return !star && parts.length > 1 ? parts : undefined;
}

/** Whether this is `a.x = b.y` on a declared key pair, one side the joined table and the other an earlier one. */
function isJoinKey(value: unknown, joined: string, walk: Walk): boolean {
  const found = comparison(value);
  if (found?.operator !== '=') return false;
  const sides = found.sides.map(qualified);
  if (sides.some((parts) => parts === undefined)) return false;
  const columns = sides.map((parts) => {
    const range = rangeOf(parts!.slice(0, -1), walk);
    return { refname: parts!.at(-2)!, name: `${range.table}.${parts!.at(-1)!}` };
  });
  const [left, right] = columns as [(typeof columns)[number], (typeof columns)[number]];
  return (
    (left.refname === joined) !== (right.refname === joined) &&
    JOIN_KEYS.some(([a, b]) => (a === left.name && b === right.name) || (a === right.name && b === left.name))
  );
}

/** Whether this compares a qualified column with a literal or parameter: all else an ON clause may hold. */
function isJoinFilter(value: unknown): boolean {
  const found = comparison(value);
  if (found === undefined) return false;
  const [left, right] = found.sides;
  return (
    (qualified(left) !== undefined && isSimpleValue(right)) ||
    (qualified(right) !== undefined && isSimpleValue(left))
  );
}

function fromItem(value: unknown, walk: Walk, count: number): void {
  const [type, body] = tagged(value);
  if (type !== 'JoinExpr') {
    addTable(value, walk);
    return;
  }
  must(count < MAX_JOINS);
  // Absent by design: isNatural, usingClause, join_using_alias, alias.
  const node = fields(body, ['jointype', 'larg', 'rarg', 'quals']);
  oneOf(node.jointype, 'JOIN_INNER', 'JOIN_LEFT');
  fromItem(node.larg, walk, count + 1);
  const joined = addTable(node.rarg, walk);
  // CROSS JOIN is an inner join without a condition. Only the tables so far are in scope.
  must(node.quals !== undefined);
  // Any other condition between columns can make the planner join on it, or give it no key at
  // all, and then hold one side in memory. Such conditions belong in WHERE.
  const rest = conjuncts(node.quals).filter((part) => !isJoinFilter(part));
  must(rest.length === 1 && isJoinKey(rest[0], joined, walk));
  expression(node.quals, { walk, depth: 0, inRange: false, sorted: false });
}

/** ORDER BY and GROUP BY entries. A bare output name is allowed where PostgreSQL reads it so. */
function entry(value: unknown, outputs: ReadonlySet<string>, context: Context): void {
  const [type, body] = tagged(value);
  if (type === 'ColumnRef') {
    const { parts, star } = reference(body);
    if (!star && parts.length === 1 && outputs.has(parts[0]!)) return;
  }
  expression(value, context);
}

function select(value: unknown, walk: Walk): void {
  const [type, body] = tagged(value);
  must(type === 'SelectStmt');
  // Absent by design: withClause, larg, rarg, valuesLists, intoClause, lockingClause,
  // windowClause, groupDistinct.
  const node = fields(body, [
    'distinctClause', 'targetList', 'fromClause', 'whereClause', 'groupClause', 'havingClause',
    'sortClause', 'limitOffset', 'limitCount', 'limitOption', 'op',
  ]);
  must(node.op === 'SETOP_NONE');
  oneOf(node.limitOption, 'LIMIT_OPTION_DEFAULT', 'LIMIT_OPTION_COUNT');
  const context: Context = { walk, depth: 0, inRange: false, sorted: false };
  const output: Context = { ...context, sorted: node.sortClause !== undefined };

  if (node.fromClause !== undefined) {
    // A second entry is a comma join.
    const from = list(node.fromClause);
    must(from.length === 1);
    fromItem(from[0], walk, 0);
  }

  const outputs = new Set<string>();
  let columns = 0;
  for (const item of list(node.targetList)) {
    const [itemType, target] = tagged(item);
    must(itemType === 'ResTarget');
    const { name, val } = fields(target, ['name', 'val', 'location']);
    if (name !== undefined) outputs.add(text(name));
    const [valueType, ref] = tagged(val);
    const star = valueType === 'ColumnRef' ? reference(ref) : undefined;
    if (star?.star) {
      const ranges = star.parts.length === 0 ? [...walk.ranges.values()] : [rangeOf(star.parts, walk)];
      must(ranges.length > 0);
      for (const range of ranges) columns += range.columns.size;
    } else {
      expression(val, output);
      columns += 1;
    }
    must(columns <= MAX_COLUMNS);
  }

  // Plain DISTINCT is a single empty node; DISTINCT ON holds expressions.
  if (node.distinctClause !== undefined) {
    const items = list(node.distinctClause);
    must(items.length === 1 && Object.keys(object(items[0])).length === 0);
  }
  if (node.whereClause !== undefined) expression(node.whereClause, context);
  if (node.havingClause !== undefined) expression(node.havingClause, context);
  if (node.groupClause !== undefined) {
    const items = list(node.groupClause);
    must(items.length <= MAX_COLUMNS);
    const named = new Set([...outputs].filter((name) => !SYSTEM_COLUMNS.has(name)));
    for (const item of items) entry(item, named, output);
  }
  if (node.sortClause !== undefined) {
    const items = list(node.sortClause);
    must(items.length <= MAX_COLUMNS);
    for (const item of items) {
      const [itemType, sort] = tagged(item);
      must(itemType === 'SortBy');
      const by = fields(sort, ['node', 'sortby_dir', 'sortby_nulls', 'location']);
      oneOf(by.sortby_dir, 'SORTBY_DEFAULT', 'SORTBY_ASC', 'SORTBY_DESC');
      oneOf(by.sortby_nulls, 'SORTBY_NULLS_DEFAULT', 'SORTBY_NULLS_FIRST', 'SORTBY_NULLS_LAST');
      entry(by.node, outputs, output);
    }
  }
  let sortedRows = 0;
  for (const limit of [node.limitOffset, node.limitCount]) {
    if (limit === undefined) continue;
    must(isSimpleValue(limit));
    expression(limit, context);
    if (node.sortClause !== undefined) sortedRows += rowCount(limit);
  }
  must(sortedRows <= MAX_SORTED_ROWS);
}

/** The value of a plain non-negative integer literal. A parameter, a cast or NULL is refused. */
function rowCount(value: unknown): number {
  const [type, body] = tagged(value);
  must(type === 'A_Const');
  const { ival } = object(body);
  // The parser omits a zero.
  const count = object(ival).ival ?? 0;
  must(typeof count === 'number' && Number.isInteger(count) && count >= 0);
  return count;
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
      ranges: new Map(),
      params: new Set(),
      nodes: 0,
      products: 0,
      sums: 0,
      likes: 0,
      calls: 0,
      aggregates: 0,
    };
    select(raw.stmt, walk);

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
