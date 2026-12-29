import { describe, expect, it } from 'vitest';
import {
  MAX_AGGREGATE_CALLS,
  MAX_ARGS,
  MAX_COLUMNS,
  MAX_DEPTH,
  MAX_IN_ITEMS,
  MAX_LIKE_OPERATORS,
  MAX_LIKE_PATTERN_CHARS,
  MAX_NODES,
  MAX_NUMBER_DIGITS,
  MAX_PRODUCT_OPERATORS,
  JOIN_KEYS,
  MAX_SCALAR_CALLS,
  MAX_SORTED_ROWS,
  MAX_STRING_CHARS,
  MAX_SUM_OPERATORS,
  SqlGuardError,
  guardSql,
} from '../../src/policy/sqlGuard.js';
import { DUPLICATED_HEAVY_JOIN, SORT_WITH_LARGE_LIMIT } from '../fixtures/pocs.js';

/** The outcome of the guard: the wrapped statement, or the error code. */
const run = (sql: string, params = 0, cap = 50) =>
  guardSql(sql, params, cap).catch((error: unknown) => {
    expect(error).toBeInstanceOf(SqlGuardError);
    expect((error as Error).message).toBe('SQL_GUARD_REJECTED');
    expect((error as { cause?: unknown }).cause).toBeUndefined();
    return (error as SqlGuardError).code;
  });

const REJECTED = 'SQL_GUARD_REJECTED';

/** A case is the SQL, or the SQL and its parameter count. */
type Case = string | [string, number];
const each = (cases: Case[]): [string, number][] => cases.map((c) => (typeof c === 'string' ? [c, 0] : c));

const rejects = (cases: Case[]) =>
  it.each(each(cases))('rejects: %s', async (sql, params) => {
    expect(await run(sql, params)).toBe(REJECTED);
  });

const accepts = (cases: Case[]) =>
  it.each(each(cases))('accepts: %s', async (sql, params) => {
    expect(await run(sql, params)).toContain('AS gk_guarded LIMIT 51');
  });

const times = <T>(n: number, make: (index: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));

/** The one-past-the-limit case is refused and the at-the-limit case is not. */
async function bound(limit: number, sql: (n: number) => Case): Promise<void> {
  const [[at, atParams]] = each([sql(limit)]) as [[string, number]];
  const [[past, pastParams]] = each([sql(limit + 1)]) as [[string, number]];
  expect(await run(at, atParams), at).toContain('gk_guarded');
  expect(await run(past, pastParams), past).toBe(REJECTED);
}

// A query must not leave the byte-order collation of the database: see src/db/collationCheck.ts.
describe('mcp05_sql_guard_rejected: every COLLATE clause', () => {
  const join = 'FROM customers c JOIN orders o ON o.customer_id = c.id';
  rejects([
    'SELECT name COLLATE "en_US" FROM customers',
    'SELECT name COLLATE "C" FROM customers',
    'SELECT name COLLATE "POSIX" FROM customers',
    'SELECT name COLLATE "default" FROM customers',
    'SELECT name COLLATE pg_catalog."C" FROM customers',
    'SELECT name COLLATE pg_catalog."default" FROM customers',
    'SELECT name COLLATE pg_catalog."en_US" AS n FROM customers',
    ["SELECT $1 COLLATE \"en_US\" > $2", 2],
    'SELECT id FROM customers WHERE name COLLATE "en_US" > \'a\'',
    'SELECT id FROM customers WHERE name > \'a\' COLLATE "en_US"',
    `SELECT c.id ${join} AND c.name COLLATE "en_US" > 'a'`,
    `SELECT c.id FROM customers c JOIN daily_revenue d ON c.region COLLATE "en_US" = d.region`,
    'SELECT name FROM customers ORDER BY name COLLATE "en_US"',
    'SELECT name FROM customers ORDER BY name COLLATE "en_US" DESC LIMIT 10',
    'SELECT count(*) FROM customers GROUP BY name COLLATE "en_US"',
    'SELECT region FROM customers GROUP BY region HAVING region COLLATE "en_US" > \'a\'',
    'SELECT CASE WHEN name COLLATE "en_US" > \'a\' THEN 1 END FROM customers',
    'SELECT CASE WHEN id > 1 THEN name COLLATE "en_US" END FROM customers',
    'SELECT coalesce(notes COLLATE "en_US", name) FROM customers',
    'SELECT length(name COLLATE "en_US") FROM customers',
    'SELECT count(name COLLATE "en_US") FROM customers',
    'SELECT count(*) FILTER (WHERE name COLLATE "en_US" > \'a\') FROM customers',
    'SELECT \'a\'::text COLLATE "en_US"',
    'SELECT id FROM customers WHERE name LIKE \'a%\' COLLATE "en_US"',
    'SELECT id FROM customers WHERE name COLLATE "en_US" IN (\'a\')',
    'SELECT id FROM customers WHERE name COLLATE "en_US" BETWEEN \'a\' AND \'b\'',
    'SELECT id FROM customers WHERE name COLLATE "en_US" IS NULL',
  ]);
});

describe('mcp05_sql_guard_rejected: statements', () => {
  rejects([
    '',
    '   ',
    ';',
    '-- only a comment',
    'not sql at all',
    "SELECT 'unterminated",
    'SELECT 1 /* unterminated',
    'SELECT 1\0; DROP TABLE orders',
    'DROP TABLE analytics.orders',
    'INSERT INTO analytics.orders (id) VALUES (999)',
    "UPDATE analytics.orders SET status = 'x'",
    'DELETE FROM analytics.orders',
    'TRUNCATE analytics.orders',
    'SET statement_timeout = 0',
    'RESET ALL',
    'SHOW server_version',
    'BEGIN',
    'COMMIT',
    'COPY analytics.orders TO STDOUT',
    'EXPLAIN ANALYZE SELECT 1',
    'PREPARE p AS SELECT 1',
    "DO 'x'",
    'SELECT * INTO stolen FROM analytics.orders',
    'SELECT * FROM analytics.orders FOR UPDATE',
    'SELECT * FROM analytics.orders FOR SHARE',
    'SELECT * FROM analytics.orders FOR NO KEY UPDATE',
    'SELECT 1; SELECT 2',
    'SELECT 1; DROP TABLE analytics.orders',
    'SELECT 1 -- x\n; DROP TABLE analytics.orders',
  ]);
});

describe('one flat SELECT: no WITH, set operation, VALUES or subquery', () => {
  rejects([
    // WITH in every form.
    'WITH a AS (SELECT 1) SELECT 1',
    'WITH a AS (SELECT id FROM orders) SELECT id FROM orders',
    'WITH orders AS (SELECT * FROM orders) SELECT * FROM orders',
    'WITH a AS MATERIALIZED (SELECT 1) SELECT 1',
    'WITH a AS NOT MATERIALIZED (SELECT 1) SELECT 1',
    'WITH RECURSIVE r AS (SELECT 1) SELECT 1',
    'WITH d AS (DELETE FROM analytics.orders RETURNING *) SELECT 1',
    "WITH i AS (INSERT INTO analytics.orders (id) VALUES (1) RETURNING id) SELECT 1",
    'WITH u AS (UPDATE analytics.orders SET memo = NULL RETURNING *) SELECT 1',
    // Set operations.
    'SELECT id FROM orders UNION SELECT id FROM customers',
    'SELECT id FROM orders UNION ALL SELECT id FROM orders',
    'SELECT id FROM orders INTERSECT SELECT id FROM customers',
    'SELECT id FROM orders EXCEPT SELECT 1',
    // VALUES.
    'VALUES (1)',
    'SELECT * FROM (VALUES (1)) v',
    // Subqueries anywhere.
    // Naming no column of theirs, so only the ban on the subquery itself refuses these.
    'SELECT 1 FROM (SELECT 1) s',
    'SELECT count(*) FROM (SELECT * FROM pg_class) s',
    'SELECT 1 FROM orders o JOIN (SELECT 1) s ON s.x = o.id',
    'SELECT * FROM (SELECT * FROM orders) s',
    'SELECT id FROM (SELECT id FROM orders) s',
    'SELECT (SELECT 1)',
    'SELECT (SELECT max(id) FROM orders) FROM customers',
    'SELECT id FROM orders WHERE EXISTS (SELECT 1 FROM customers)',
    'SELECT id FROM orders WHERE id IN (SELECT id FROM customers)',
    'SELECT id FROM orders WHERE id = ANY (SELECT id FROM customers)',
    'SELECT id FROM orders WHERE id > ALL (SELECT id FROM customers)',
    'SELECT id FROM orders WHERE id = (SELECT 1)',
    'SELECT id FROM orders ORDER BY (SELECT 1)',
    'SELECT c.id FROM customers c JOIN orders o ON o.customer_id = c.id AND EXISTS (SELECT 1)',
    'SELECT c.id FROM customers c, LATERAL (SELECT id FROM orders) s',
    'SELECT c.id FROM customers c JOIN LATERAL (SELECT id FROM orders) s ON s.id = c.id',
    // Functions in FROM.
    'SELECT * FROM generate_series(1, 1000000000)',
    "SELECT * FROM dblink('x', 'select 1') AS t(a int)",
    'SELECT 1 FROM orders o JOIN generate_series(1, 2) g ON g = o.id',
  ]);
});

describe('mcp05_sql_guard_rejected: relations', () => {
  rejects([
    'SELECT * FROM pg_class',
    'SELECT * FROM pg_catalog.pg_class',
    'SELECT * FROM information_schema.tables',
    'SELECT * FROM public.orders',
    'SELECT * FROM other.analytics.orders',
    'SELECT * FROM pg_authid',
    'SELECT * FROM "Orders"',
    'SELECT 1 FROM orders o JOIN pg_roles r ON r.oid = o.id',
    'SELECT * FROM orders AS o(a, b)',
    'SELECT * FROM analytics.orders TABLESAMPLE system(1)',
  ]);
});

describe('joins', () => {
  const on = (condition: string) => `SELECT c.id FROM customers c JOIN orders o ON ${condition}`;

  rejects([
    'SELECT 1 FROM orders, customers',
    'SELECT 1 FROM orders o, customers c WHERE o.customer_id = c.id',
    'SELECT 1 FROM orders CROSS JOIN customers',
    'SELECT 1 FROM orders NATURAL JOIN customers',
    'SELECT 1 FROM orders JOIN customers USING (id)',
    'SELECT 1 FROM orders o RIGHT JOIN customers c ON o.customer_id = c.id',
    'SELECT 1 FROM orders o FULL JOIN customers c ON o.customer_id = c.id',
    'SELECT 1 FROM (orders o JOIN customers c ON o.customer_id = c.id) AS j',
    'SELECT 1 FROM orders o JOIN customers c ON o.customer_id = c.id AS j',
    // The right side may not be a join of its own.
    'SELECT 1 FROM customers c JOIN (orders o JOIN support_metrics s ON s.id = o.id) ON o.customer_id = c.id',
    // Conditions that would act as a cross join.
    on('true'),
    on('1 = 1'),
    on('o.id > 0'),
    on('o.id = o.id'),
    on('c.id = c.id'),
    on('o.customer_id = 1'),
    on('o.customer_id > c.id'),
    on('o.customer_id <> c.id'),
    on('o.customer_id = c.id OR true'),
    on('NOT (o.customer_id = c.id)'),
    on('customer_id = c.id'),
    on('coalesce(o.customer_id, 1) = c.id'),
    on('o.customer_id = c.id + 0'),
    // The third table must be tied to an earlier one, not only the first two to each other.
    'SELECT 1 FROM customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics s ON o.customer_id = c.id',
    'SELECT 1 FROM customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics s ON s.id = s.customer_id',
    // A table that is only joined later is not in scope yet.
    'SELECT 1 FROM customers c JOIN orders o ON o.customer_id = s.id JOIN support_metrics s ON s.id = c.id',
  ]);

  accepts([
    on('o.customer_id = c.id'),
    on('c.id = o.customer_id AND o.amount_cents > 0'),
    on("o.amount_cents > 0 AND (o.customer_id = c.id AND o.status = 'paid')"),
    'SELECT c.name, o.amount_cents FROM analytics.customers c JOIN analytics.orders AS o ON o.customer_id = c.id',
    'SELECT orders.id FROM customers LEFT JOIN orders ON analytics.orders.customer_id = analytics.customers.id',
    `SELECT c.name, o.id, s.subject FROM customers c
       JOIN orders o ON o.customer_id = c.id LEFT OUTER JOIN support_metrics s ON s.customer_id = c.id`,
    'SELECT c.name, d.day FROM customers c INNER JOIN daily_revenue d ON d.region = c.region',
  ]);

  it('allows two joins and no third', async () => {
    const two =
      'SELECT 1 FROM customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics s ON s.customer_id = c.id';
    expect(await run(two)).toContain('gk_guarded');
    expect(await run(`${two} JOIN daily_revenue d ON d.region = c.region`)).toBe(REJECTED);
  });

  it.each([
    ['the same table twice', 'SELECT 1 FROM orders a JOIN orders b ON a.id = b.id'],
    ['the same table with and without schema', 'SELECT 1 FROM orders a JOIN analytics.orders b ON a.id = b.id'],
    [
      'the same range name twice',
      'SELECT 1 FROM customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics o ON o.id = c.id',
    ],
    ['an alias that is another table', 'SELECT 1 FROM orders AS customers'],
    ['an alias that is another table, in a join', 'SELECT 1 FROM orders o JOIN customers AS support_metrics ON o.id = support_metrics.id'],
  ])('rejects %s', async (_label, sql) => {
    expect(await run(sql)).toBe(REJECTED);
  });

  it('accepts an alias equal to its own table name', async () => {
    expect(await run('SELECT orders.id FROM orders AS orders')).toContain('gk_guarded');
  });
});

describe('column resolution: whole rows, system columns and row.function', () => {
  rejects([
    'SELECT c FROM customers c',
    'SELECT customers FROM analytics.customers',
    'SELECT length(c::text) FROM customers c',
    'SELECT c.*::text FROM customers c',
    'SELECT coalesce(c.*) FROM customers c',
    'SELECT count(c.*) FROM customers c',
    'SELECT id FROM customers c WHERE c.* IS NOT NULL',
    'SELECT count(*) FROM customers c GROUP BY c',
    'SELECT id FROM customers c ORDER BY c',
    'SELECT id AS c FROM customers c ORDER BY c::text',
    'SELECT id AS n FROM customers c WHERE n > 0',
    'SELECT id AS n FROM customers c ORDER BY n + 1',
    'SELECT nope FROM customers',
    'SELECT x.id FROM customers c',
    'SELECT customers.id FROM customers c',
    'SELECT analytics.customers.id FROM customers c',
    'SELECT public.customers.id FROM customers',
    'SELECT c.amount_cents FROM customers c',
    'SELECT c.id FROM customers c JOIN orders o ON o.customer_id = c.nope AND o.customer_id = c.id',
    'SELECT id FROM orders o WHERE o.name IS NULL',
    'SELECT (c).id FROM customers c',
    'SELECT c.id.x FROM customers c',
    ...['tableoid', 'ctid', 'xmin', 'xmax', 'cmin', 'cmax'].flatMap((name) => [
      `SELECT ${name} FROM orders`,
      `SELECT o.${name} FROM orders o`,
    ]),
    "SELECT id FROM orders WHERE tableoid = '1'",
    'SELECT id FROM orders ORDER BY ctid',
    // PostgreSQL reads this GROUP BY as the system column, not the output name.
    'SELECT count(*) AS xmin FROM orders GROUP BY xmin',
    // Attribute notation calls a function on the row.
    'SELECT c.pg_column_size FROM analytics.customers c',
    'SELECT analytics.customers.row_to_json FROM analytics.customers',
    'SELECT (c).pg_typeof FROM analytics.customers c',
  ]);

  accepts([
    'SELECT id AS xmin FROM orders ORDER BY xmin',
    'SELECT id AS ctid FROM orders',
    'SELECT status AS s, count(*) AS n FROM orders GROUP BY s ORDER BY n DESC, s',
    'SELECT analytics.orders.id FROM analytics.orders',
    'SELECT orders.id FROM analytics.orders',
  ]);
});

describe('mcp05_sql_guard_rejected: functions, operators and syntax', () => {
  rejects([
    "SELECT set_config('transaction_read_only', 'off', true)",
    "SELECT current_setting('server_version')",
    "SELECT pg_read_file('/etc/passwd')",
    'SELECT pg_sleep(10)',
    'SELECT pg_catalog.pg_sleep(1)',
    'SELECT pg_cancel_backend(1)',
    'SELECT pg_advisory_lock(1)',
    "SELECT query_to_xml('select 1', true, true, '')",
    'SELECT lo_create(0)',
    "SELECT repeat('a', 100000000)",
    "SELECT lpad('a', 100000000)",
    "SELECT format('%100000000s', 'a')",
    "SELECT concat('a', 'b')",
    "SELECT replace('aaa', 'a', 'aaaa')",
    'SELECT string_agg(memo, memo) FROM orders',
    'SELECT array_agg(memo) FROM orders',
    'SELECT md5(memo) FROM orders',
    'SELECT version()',
    "SELECT nextval('s')",
    'SELECT unnest(array[1,2])',
    'SELECT generate_series(1, 1000000000)',
    "SELECT pg_catalog.lower('a')",
    'SELECT public.lower(name) FROM customers',
    'SELECT now()',
    'SELECT current_user',
    'SELECT current_date',
    'SELECT user',
    // Forms that were allowed before the guard was narrowed.
    'SELECT round(avg(amount_cents), 2) FROM orders',
    'SELECT trunc(avg(amount_cents), 1000) FROM orders',
    'SELECT abs(amount_cents) FROM orders',
    'SELECT trim(name) FROM customers',
    'SELECT substring(name, 1, 2) FROM customers',
    "SELECT substring(name, '(x+)+y') FROM customers",
    "SELECT position('a' in name) FROM customers",
    'SELECT extract(year FROM signed_up) FROM customers',
    'SELECT greatest(id, 1) FROM customers',
    'SELECT bool_and(id > 0) FROM customers',
    'SELECT CASE id WHEN 1 THEN 2 END FROM customers',
    'SELECT id IS DISTINCT FROM 1 FROM customers',
    'SELECT (id > 1) IS TRUE FROM customers',
    'SELECT id FROM customers WHERE id BETWEEN SYMMETRIC 2 AND 1',
    // Operators.
    "SELECT 'a' ~ '(a+)+'",
    "SELECT name SIMILAR TO 'a' FROM customers",
    "SELECT name LIKE 'a#%' ESCAPE '#' FROM customers",
    "SELECT 'a' || 'b'",
    'SELECT 2 ^ 2',
    'SELECT id ^ id FROM orders',
    'SELECT |/ 4',
    'SELECT @ 1',
    'SELECT 1 & 1',
    'SELECT 1 << 30',
    'SELECT 1 OPERATOR(pg_catalog.=) 1',
    // Rows, arrays, collation, windows, grouping sets.
    'SELECT row(1, 2)',
    'SELECT (1, 2) = (1, 2)',
    'SELECT array[1]',
    'SELECT 1 = ANY(array[1])',
    'SELECT name COLLATE "C" FROM customers',
    'SELECT count(*) OVER () FROM orders',
    'SELECT sum(id) OVER (PARTITION BY status) FROM orders',
    'SELECT count(*) FROM orders WINDOW w AS (PARTITION BY status)',
    'SELECT count(*) FROM orders GROUP BY CUBE (status)',
    'SELECT count(*) FROM orders GROUP BY ROLLUP (status)',
    'SELECT count(*) FROM orders GROUP BY GROUPING SETS (status)',
    'SELECT count(*) FROM orders GROUP BY DISTINCT status',
    'SELECT DISTINCT ON (status) status FROM orders',
    'SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY id) FROM orders',
    'SELECT count(id ORDER BY id) FROM orders',
    'SELECT lower(DISTINCT name) FROM customers',
    'SELECT lower(name) FILTER (WHERE true) FROM customers',
    'SELECT lower(*) FROM customers',
    'SELECT * FROM orders FETCH FIRST 1 ROW WITH TIES',
    "SELECT B'1'",
    'SELECT xmlelement(name x)',
    "SELECT JSON_EXISTS('{}'::jsonb, '$.a')",
    "SELECT date_trunc(name, ordered_at) FROM orders, customers",
    "SELECT date_trunc('millennium', ordered_at) FROM orders",
    'SELECT date_trunc($1, ordered_at) FROM orders',
    "SELECT date_trunc('day', interval '1 day')",
    "SELECT date_trunc('day', ordered_at, 'UTC') FROM orders",
    'SELECT date_trunc(status, ordered_at) FROM orders',
    'SELECT upper(id) FROM orders',
    'SELECT sum(memo) FROM orders',
    "SELECT sum('1') FROM orders",
    'SELECT max(id > 0) FROM orders',
  ]);
});

describe('mcp05_reg_casts_rejected', () => {
  rejects([
    "SELECT 'pg_authid'::regclass",
    "SELECT 'postgres'::regrole",
    "SELECT CAST('pg_authid' AS regclass)",
    "SELECT regclass 'pg_authid'",
    "SELECT 'pg_authid'::pg_catalog.regclass",
    "SELECT '{pg_authid}'::regclass[]",
    "SELECT 'x'::regproc",
    "SELECT 'x'::regprocedure",
    "SELECT 'x'::regoper",
    "SELECT 'x'::regoperator",
    "SELECT 'x'::regtype",
    "SELECT 'x'::regnamespace",
    "SELECT 'x'::regconfig",
    "SELECT 'x'::regdictionary",
    "SELECT 'x'::regcollation",
    "SELECT 1::oid",
    "SELECT '{}'::json",
    "SELECT '{1}'::int4[]",
    "SELECT 1::public.text",
    'SELECT 1::float8',
    "SELECT 'a'::varchar(10)",
    'SELECT 1::numeric(1000, 0)',
    'SELECT orders::orders FROM analytics.orders',
  ]);
});

describe('no wide number reaches an operator', () => {
  const from = (expression: string) => `SELECT ${expression} FROM orders`;

  rejects(
    [
      // Written as literals.
      '1e65000',
      '1E5',
      '1.5e3',
      '1_000.5',
      '1_000_000_000_000',
      '0x1FFFFFFFFF',
      '-0x1FFFFFFFFF',
      '0o77777777777777',
      '0b111111111111111111111111111111111',
      '- /* c */ 1e5',
      // Written as strings, then coerced.
      "'1e65000'::numeric",
      "numeric '1e65000'",
      "CAST('NaN' AS numeric)",
      "'Infinity'::numeric",
      "'1e65000'::text::numeric",
      "('1e65000'::text)::numeric",
      "lower('1E65000')::numeric",
      "avg(id) * '1e65000'",
      "'1e65000' * id",
      "id + '1'",
      "-'1'",
      "avg(amount_cents) - '1e65000'",
      "coalesce(avg(id), '1e65000')",
      "coalesce('1e65000', avg(id))",
      "coalesce(null, '1e65000', avg(id))",
      "nullif('1e65000', avg(id))",
      "nullif(avg(id), '1e65000')",
      "CASE WHEN true THEN '1e65000' ELSE avg(id) END",
      "CASE WHEN true THEN avg(id) ELSE '1e65000' END",
      "coalesce(coalesce('1e65000', '2'), avg(id))",
      // Read from a text column, whose content is not trusted.
      'memo::numeric',
      'CAST(memo AS numeric)',
      'lower(memo)::numeric',
      "coalesce(memo, '0')::numeric",
      'max(memo)::numeric',
      'memo * 2',
      'sum(memo::numeric)',
    ].map(from),
  );

  rejects(
    ['$1::numeric', 'CAST($1 AS numeric)', 'avg(id) * $1', '$1 * id', '$1 + 1', 'coalesce(avg(id), $1)', '$1::text::numeric', 'sum($1)'].map(
      (expression): Case => [from(expression), 1],
    ),
  );

  accepts([
    [from('$1::int8 * amount_cents'), 1],
    [from('amount_cents > $1'), 1],
    ['SELECT id FROM orders GROUP BY id HAVING avg(amount_cents) > $1', 1],
    from("'12'::int * 2"),
    from('memo::int + 1'),
    from('CAST(amount_cents AS numeric) * 2 / 100 % 7'),
    from('coalesce(avg(amount_cents), 0) / 100'),
    from('coalesce(sum(amount_cents), 0.0)'),
    from("coalesce(memo, '1e65000')"),
    from("nullif(status, 'x')"),
    from('amount_cents / nullif(id, 0)'),
    from('- 5 + -(1.5) + .5 + 5.'),
  ]);

  // The parser folds these into ordinary 32-bit integers.
  accepts([from('0x10 + 0o7 + 0b11 + 1_000 + -0x10'), from('- /* /* */ 5 */ 5 - -- 1e65000\n 2.5')]);

  // Each was accepted while the guard read the source text again to check a literal.
  describe('a sign and a comment in front of a wide literal', () => {
    const nested = '(-/* /* */ 5 */ 1e65000)';
    rejects([
      'SELECT -/* /* */ 5 */ 1e65000 AS a',
      'SELECT - -- 5\n 1e65000 AS a',
      `SELECT ${Array(5).fill(nested).join(' * ')} > 0 AS a FROM orders`,
      'SELECT - /* 5 */ -- 5\n /* /* 5 */ */ 1e65000',
      "SELECT CAST(-/* /* */ 5 */ 1e65000 AS numeric)",
      'SELECT -/* /* */ 5 */ 1234567890123456789.5',
    ]);
  });

  // With no typed operand PostgreSQL computes these in double precision, not in integers.
  rejects([
    from('+NULL'),
    from('-NULL'),
    from('- (NULL)'),
    from('NULL + NULL'),
    from('coalesce(+NULL, 999999999999999999) * 999999999999999999'),
    from('-coalesce(NULL, NULL)'),
    from('(CASE WHEN true THEN NULL END) * NULL'),
  ]);
  accepts([from('id + NULL'), from('NULL * amount_cents')]);

  it('limits the digits of a literal', async () => {
    await bound(MAX_NUMBER_DIGITS, (n) => `SELECT ${'9'.repeat(n)}`);
    await bound(MAX_NUMBER_DIGITS, (n) => `SELECT -${'9'.repeat(n - 1)}.9`);
    await bound(MAX_NUMBER_DIGITS, (n) => `SELECT id FROM orders WHERE id < 0.${'9'.repeat(n - 1)}`);
  });
});

// The two queries of the earlier reviews of this card, in their original shape.
describe('card 1.3 reviewer proofs of concept', () => {
  it('R1: a reused range name hides a heavy subquery behind an outer table', async () => {
    const k = 30;
    let s = 'SELECT x.* FROM (SELECT id FROM customers) x';
    for (let n = 0; n < 4; n += 1) s = `SELECT x.* FROM (SELECT ${Array(k).fill('id').join('+')} AS id FROM (${s}) y) x`;
    const query = `SELECT l.id FROM support_metrics x, LATERAL (${s}) l`;
    expect(query).toHaveLength(620);
    expect(await run(query)).toBe(REJECTED);
  });

  const balanced = (n: number, term: string): string =>
    n === 1 ? term : `(${balanced(Math.floor(n / 2), term)}+${balanced(n - Math.floor(n / 2), term)})`;

  it('R2: large numeric multiplications in one row, which statement_timeout does not stop', async () => {
    const query = `WITH c AS MATERIALIZED(SELECT 1e65000::numeric-1 AS id) SELECT (${balanced(230, 'id*id')}) > 0 AS a FROM c`;
    expect(await run(query)).toBe(REJECTED);
  });

  it.each([
    ['a literal', '1e65000::numeric', 0],
    ['a string', "'1e65000'::numeric", 0],
    ['a parameter', '$1::numeric', 1],
    ['a text column', 'memo::numeric', 0],
    ['an implicit string', "(avg(id)*'1e65000')", 0],
  ])('R2 without a CTE, from %s', async (_label, value, params) => {
    const term = `${value}*${value}`;
    for (const terms of [1, 2, 40]) {
      expect(await run(`SELECT (${balanced(terms, term)}) > 0 AS a FROM orders`, params)).toBe(REJECTED);
    }
  });
});

describe('strict parameter parity', () => {
  it.each([
    ['SELECT $1', 0],
    ['SELECT 1', 1],
    ['SELECT $2', 1],
    ['SELECT $1, $3', 2],
    ['SELECT $1, $2', 1],
    ['SELECT $0', 0],
    ['SELECT $2147483647', 1],
  ])('rejects %s with %i params', async (sql, count) => {
    expect(await run(sql, count)).toBe(REJECTED);
  });

  it('accepts exactly $1..$N, repeated or not', async () => {
    expect(await run('SELECT $2, $1, $1', 2)).toContain('SELECT $2, $1, $1');
  });
});

describe('hard bounds', () => {
  it('nodes', async () => {
    // A target, the AND, and three nodes per condition.
    await bound((MAX_NODES - 2 - ((MAX_NODES - 2) % 3)) / 3, (n) => `SELECT 1 FROM orders WHERE ${times(n, () => 'id > 0').join(' AND ')}`);
  });

  it('depth, and keeps working after very deep input', async () => {
    await bound(MAX_DEPTH - 1, (n) => `SELECT ${'NOT '.repeat(n)}true`);
    expect(await run(`SELECT ${'('.repeat(50_000)}1${')'.repeat(50_000)}`)).toBe(REJECTED);
    expect(await run('SELECT 1')).toContain('SELECT 1');
  });

  it('result columns, as written', async () => {
    await bound(MAX_COLUMNS, (n) => `SELECT ${times(n, (i) => `1 AS c${i}`).join(', ')}`);
  });

  it('result columns, with * expanded', async () => {
    const tables = 'customers c JOIN orders o ON o.customer_id = c.id';
    // customers 5 and orders 6.
    await bound(MAX_COLUMNS - 11, (n) => `SELECT *, ${times(n, (i) => `c.id AS a${i}`).join(', ')} FROM ${tables}`);
    await bound(MAX_COLUMNS - 6, (n) => `SELECT o.*, ${times(n, (i) => `c.id AS a${i}`).join(', ')} FROM ${tables}`);
    for (const sql of ['SELECT c.*, c.*, c.*, c.*, c.* FROM customers c', 'SELECT *, *, *, * FROM orders']) {
      expect(await run(sql)).toBe(REJECTED);
    }
  });

  it('GROUP BY and ORDER BY entries', async () => {
    await bound(MAX_COLUMNS, (n) => `SELECT count(*) FROM orders GROUP BY ${times(n, () => 'id').join(', ')}`);
    await bound(MAX_COLUMNS, (n) => `SELECT id FROM orders ORDER BY ${times(n, () => 'id').join(', ')}`);
  });

  it('IN list', async () => {
    await bound(MAX_IN_ITEMS, (n) => `SELECT id FROM orders WHERE id IN (${times(n, (i) => i).join(', ')})`);
  });

  it('coalesce arguments and CASE branches', async () => {
    await bound(MAX_ARGS, (n) => `SELECT coalesce(${times(n, () => 'memo').join(', ')}) FROM orders`);
    await bound(MAX_ARGS, (n) => `SELECT CASE ${times(n, () => 'WHEN true THEN 1').join(' ')} END`);
  });

  it('string literal length', async () => {
    await bound(MAX_STRING_CHARS, (n) => `SELECT '${'a'.repeat(n)}'`);
  });

  it('multiplications, divisions and remainders', async () => {
    for (const operator of ['*', '/', '%']) {
      await bound(MAX_PRODUCT_OPERATORS, (n) => `SELECT id${` ${operator} 2`.repeat(n)} FROM orders`);
    }
    // Over the whole statement, not per expression.
    await bound(MAX_PRODUCT_OPERATORS, (n) => `SELECT ${times(n, (i) => `id * 2 AS c${i}`).join(', ')} FROM orders`);
  });

  it('additions and subtractions, unary ones included', async () => {
    await bound(MAX_SUM_OPERATORS, (n) => `SELECT id${' + 1'.repeat(n)} FROM orders`);
    await bound(MAX_SUM_OPERATORS, (n) => `SELECT id${' - 1'.repeat(n)} FROM orders`);
    await bound(MAX_SUM_OPERATORS, (n) => `SELECT ${times(n, (i) => `- id AS c${i}`).join(', ')} FROM orders`);
  });

  it('LIKE pattern length', async () => {
    await bound(MAX_LIKE_PATTERN_CHARS, (n) => `SELECT id FROM orders WHERE memo LIKE '${'%'.repeat(n)}'`);
  });

  it('LIKE operators', async () => {
    await bound(MAX_LIKE_OPERATORS, (n) => `SELECT id FROM orders WHERE ${times(n, () => "memo ILIKE 'a%'").join(' OR ')}`);
  });

  // Written out: raising the cap raises what one row can copy.
  rejects(
    ['lower(name)', 'name::text'].map((call) => `SELECT ${times(9, (i) => `${call} AS c${i}`).join(', ')} FROM customers`),
  );

  it('aggregate calls, over the whole statement', async () => {
    await bound(MAX_AGGREGATE_CALLS, (n) => `SELECT ${times(n, (i) => `count(DISTINCT coalesce(memo, '${i}')) AS c${i}`).join(', ')} FROM orders`);
    await bound(MAX_AGGREGATE_CALLS, (n) => `SELECT 1 FROM orders HAVING ${times(n, () => 'max(id) > 0').join(' AND ')}`);
  });

  // Each cast from text reads the whole value into a new copy.
  it('casts from a text value count with the scalar calls', async () => {
    const forms = [
      'memo::int IS NULL', 'memo::int2 IS NULL', 'memo::int8 IS NULL', 'memo::bool', 'memo::date IS NULL',
      'memo::timestamp IS NULL', 'CAST(memo AS timestamptz) IS NULL', "coalesce(memo, '1')::int > 0",
    ];
    for (const form of [...forms, ...["lower(memo) = 'x'"]]) {
      await bound(MAX_SCALAR_CALLS, (n) => `SELECT id FROM orders WHERE ${times(n, () => form).join(' AND ')}`);
    }
    await bound(MAX_SCALAR_CALLS, (n) => `SELECT id FROM orders WHERE ${times(n, (i) => forms[i % forms.length]!).join(' AND ')}`);
  });

  it('casts of numbers and times to text count with the scalar calls', async () => {
    for (const form of ["id::text = '1'", "CAST(ordered_at AS text) <> ''"]) {
      await bound(MAX_SCALAR_CALLS, (n) => `SELECT id FROM orders WHERE ${times(n, () => form).join(' AND ')}`);
    }
  });

  it('does not count casts of literals, parameters and numbers', async () => {
    const forms = ["'1'::int > 0", "$1::int8 > 0", "date '2026-01-01' IS NULL", 'amount_cents::numeric > 0'];
    expect(await run(`SELECT id FROM orders WHERE ${times(20, (i) => forms[i % forms.length]!).join(' AND ')}`, 1)).toContain(
      'gk_guarded',
    );
  });

  it('scalar function calls and casts to text, together', async () => {
    const calls = ["lower(memo) = 'x'", "upper(memo) = 'x'", 'length(memo) > 1', "date_trunc('day', ordered_at) IS NULL"];
    const casts = ["memo::text = 'x'", "CAST(memo AS text) = 'x'", "memo::pg_catalog.text = 'x'"];
    for (const forms of [calls, casts, [...calls, ...casts]]) {
      await bound(MAX_SCALAR_CALLS, (n) => `SELECT id FROM orders WHERE ${times(n, (i) => forms[i % forms.length]!).join(' AND ')}`);
    }
  });

  rejects([
    // A pattern whose length the guard cannot see.
    ['SELECT id FROM orders WHERE memo LIKE $1', 1],
    'SELECT id FROM orders WHERE memo LIKE status',
    "SELECT id FROM orders WHERE memo LIKE lower('A%')",
    // Each level of BETWEEN copies its left operand.
    'SELECT id FROM orders WHERE (id BETWEEN 1 AND 2) BETWEEN false AND true',
    'SELECT id FROM orders WHERE (id NOT BETWEEN 1 AND 2) NOT BETWEEN false AND true',
    'SELECT id FROM orders WHERE id BETWEEN 1 AND (CASE WHEN id BETWEEN 1 AND 2 THEN 3 END)',
    'SELECT id FROM orders WHERE (id IN (1, 2)) IN (true, false)',
    'SELECT id FROM orders WHERE (id IN (1, 2)) BETWEEN false AND true',
    "SELECT id FROM orders WHERE (memo LIKE 'a%') IN (true, false)",
    "SELECT id FROM orders WHERE (memo LIKE 'a%') BETWEEN false AND true",
    // An item computed from a row would evaluate the left operand once per item.
    'SELECT id FROM orders WHERE lower(memo) IN (status, memo)',
    'SELECT id FROM orders WHERE id IN (1, id)',
  ]);
});

// A hash aggregate checks work_mem when it creates a group; a text minimum or maximum grows
// afterwards, to groups times cell size.
describe('no minimum or maximum of text', () => {
  const joined =
    'customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics s ON s.customer_id = c.id';

  it('review B1: one large cell kept once for every group', async () => {
    expect(await run(`SELECT s.id FROM ${joined} GROUP BY s.id HAVING max(c.notes)>'b'`)).toBe(REJECTED);
  });

  it('review B1: the same with ten terms, which ran the backend out of memory', async () => {
    const terms = times(10, (i) => `max(coalesce(c.notes,'${i}'))>'b'`).join(' AND ');
    expect(await run(`SELECT s.id FROM ${joined} GROUP BY s.id HAVING ${terms}`)).toBe(REJECTED);
  });

  rejects(
    [
      'max(memo)', 'min(memo)', 'max(lower(memo))', "max(coalesce(memo, ''))", "min(nullif(memo, 'x'))",
      'max(CASE WHEN true THEN memo END)', 'max(id::text)', 'max(ordered_at::text)', "max('a')", 'max($1)',
    ].map((expression): Case => [`SELECT ${expression} FROM orders`, expression.includes('$1') ? 1 : 0]),
  );

  accepts(['SELECT status, max(id), min(amount_cents), max(ordered_at), max(length(memo)), min(memo::int) FROM orders GROUP BY status']);
});

// A sort under the outer LIMIT keeps its top rows in memory whatever their size.
describe('no new text copies in the rows of a sorted statement', () => {
  rejects([
    'SELECT lower(name) FROM customers ORDER BY id',
    'SELECT upper(name) AS n FROM customers ORDER BY n',
    'SELECT id FROM customers ORDER BY lower(name)',
    "SELECT coalesce(lower(notes), '') FROM customers ORDER BY 1",
    'SELECT length(upper(name)) FROM customers ORDER BY id',
    "SELECT CASE WHEN lower(name) = 'x' THEN 1 END FROM customers ORDER BY id",
    'SELECT count(DISTINCT lower(name)) FROM customers ORDER BY 1',
    'SELECT lower(name) AS n, count(*) FROM customers GROUP BY n ORDER BY count(*)',
    'SELECT lower(name) FROM customers ORDER BY id LIMIT 5',
    // Not selected, and still carried into the sort.
    'SELECT count(*) FROM customers GROUP BY lower(name) ORDER BY 1',
    'SELECT id FROM customers GROUP BY id, upper(name) ORDER BY id',
  ]);

  accepts([
    'SELECT lower(name), upper(name) FROM customers',
    'SELECT count(*) FROM customers GROUP BY lower(name)',
    "SELECT name FROM customers WHERE lower(name) = 'x' ORDER BY name",
    "SELECT region FROM customers GROUP BY region HAVING upper(region) <> 'X' ORDER BY region",
    'SELECT name, length(notes), notes::text FROM customers ORDER BY name',
    'SELECT c.id FROM customers c JOIN orders o ON o.customer_id = c.id WHERE lower(o.memo) <> c.name ORDER BY c.id',
  ]);
});

describe('allowed queries', () => {
  accepts([
    'SELECT 1',
    'SELECT * FROM analytics.customers',
    'SELECT * FROM orders',
    'TABLE analytics.daily_revenue',
    'SELECT o.*, count(*) FROM orders o GROUP BY o.id',
    'SELECT status, count(*), sum(amount_cents), avg(amount_cents), min(id), max(id) FROM orders GROUP BY status HAVING count(*) > 1 ORDER BY 2 DESC NULLS LAST LIMIT 3 OFFSET 1',
    'SELECT sum(amount_cents) / 100 AS total, max(ordered_at), min(id), count(DISTINCT memo) FROM orders',
    'SELECT count(DISTINCT customer_id) FILTER (WHERE amount_cents > 0) FROM orders',
    'SELECT DISTINCT region FROM customers ORDER BY region',
    'SELECT lower(name), upper(name), length(name), coalesce(notes, name, \'\') FROM customers',
    "SELECT date_trunc('month', ordered_at) AS month, sum(amount_cents) FROM orders GROUP BY month ORDER BY month",
    "SELECT date_trunc('day', signed_up)::date FROM customers",
    "SELECT id FROM orders WHERE ordered_at > date '2026-01-01' - interval '1 day'",
    "SELECT id FROM orders WHERE ordered_at - ordered_at < '1 day'::interval",
    "SELECT CASE WHEN amount_cents > 100 THEN 'big' ELSE 'small' END, CASE WHEN id > 1 THEN id END FROM orders",
    "SELECT id FROM orders WHERE status IN ('paid', 'open') AND memo LIKE 'a%' AND memo NOT ILIKE 'b%'",
    'SELECT id FROM orders WHERE id BETWEEN 1 AND 500 AND memo IS NOT NULL AND NOT (id > 3 OR amount_cents IS NULL)',
    'SELECT id::text, amount_cents::numeric, ordered_at::date FROM orders',
    ['SELECT id FROM orders WHERE status = $1 AND id IN ($2, $3::int) AND ordered_at BETWEEN $4 AND $5', 5],
    ['SELECT id FROM orders LIMIT $1 OFFSET $2::int', 2],
    'SELECT id FROM orders LIMIT ALL',
    'SELECT id FROM orders FETCH FIRST ROW ONLY',
    'SELECT 1;',
    "SELECT 'a;b -- c'",
  ]);

  rejects([
    'SELECT id FROM orders LIMIT 1 + 1',
    'SELECT id FROM orders LIMIT length(memo)',
    'SELECT id FROM orders OFFSET id',
    'SELECT FROM orders WHERE',
  ]);

  it('wraps the statement so that a trailing comment or semicolon cannot escape the limit', async () => {
    const wrapped = (body: string) => `SELECT * FROM (\n${body}\n) AS gk_guarded LIMIT 8`;
    expect(await run('SELECT 1 -- note', 0, 7)).toBe(wrapped('SELECT 1 -- note'));
    expect(await run('SELECT 1; -- note', 0, 7)).toBe(wrapped('SELECT 1'));
    // Offsets are in bytes, not characters.
    expect(await run("SELECT 'é€😀' ; -- é", 0, 7)).toBe(wrapped("SELECT 'é€😀' "));
    expect(await run("SELECT 'é€😀', 1.5", 0, 7)).toBe(wrapped("SELECT 'é€😀', 1.5"));
  });
});

// A sort under a LIMIT keeps that many rows in memory, whatever work_mem is.
describe('a sorted statement keeps few rows', () => {
  const sorted = (tail: string): string => `SELECT id FROM orders ORDER BY id ${tail}`;

  it('review F1: 19 text columns sorted under LIMIT 25000', async () => {
    expect(await run(SORT_WITH_LARGE_LIMIT)).toBe(REJECTED);
    // Only the limit is at fault.
    expect(await run(SORT_WITH_LARGE_LIMIT.replace('LIMIT 25000', 'LIMIT 1000'))).toContain('gk_guarded');
    expect(await run(SORT_WITH_LARGE_LIMIT.replace('LIMIT 25000', 'LIMIT 1001'))).toBe(REJECTED);
    expect(await run(SORT_WITH_LARGE_LIMIT.replace('LIMIT 25000', 'OFFSET 25000'))).toBe(REJECTED);
    expect(await run(SORT_WITH_LARGE_LIMIT.replace('LIMIT 25000', 'LIMIT $1'), 1)).toBe(REJECTED);
    const plain = 'SELECT s.comment, o.memo FROM orders o JOIN support_metrics s ON s.customer_id = o.customer_id';
    expect(await run(`${plain} ORDER BY o.id + 0 DESC LIMIT 25000`)).toBe(REJECTED);
  });

  it('bounds LIMIT plus OFFSET', async () => {
    expect(MAX_SORTED_ROWS).toBe(1000);
    await bound(MAX_SORTED_ROWS, (n) => sorted(`LIMIT ${n}`));
    await bound(MAX_SORTED_ROWS, (n) => sorted(`OFFSET ${n}`));
    await bound(MAX_SORTED_ROWS, (n) => sorted(`LIMIT ${n - 400} OFFSET 400`));
    await bound(MAX_SORTED_ROWS, (n) => sorted(`FETCH FIRST ${n} ROWS ONLY`));
    await bound(MAX_SORTED_ROWS, (n) => `SELECT DISTINCT status FROM orders ORDER BY status LIMIT ${n}`);
  });

  rejects([
    sorted('LIMIT 1001'),
    sorted('LIMIT 25000'),
    sorted('LIMIT 2147483647'),
    sorted('LIMIT 99999999999'),
    sorted('LIMIT 10 OFFSET 991'),
    sorted('LIMIT -1'),
    sorted('LIMIT 10.0'),
    sorted('LIMIT NULL'),
    sorted('LIMIT ALL'),
    sorted('OFFSET NULL'),
    sorted("LIMIT '10'"),
    sorted('LIMIT 10::int'),
    sorted('OFFSET 0::int8'),
    sorted('LIMIT +5'),
    [sorted('LIMIT $1'), 1],
    [sorted('LIMIT 10 OFFSET $1'), 1],
    [sorted('LIMIT $1::int'), 1],
  ]);

  accepts([
    sorted('LIMIT 10'),
    sorted('LIMIT 0 OFFSET 0'),
    sorted('LIMIT 500 OFFSET 500'),
    sorted(''),
    // Without ORDER BY no sort is bounded by the LIMIT: a sort for DISTINCT or GROUP BY keeps to work_mem.
    'SELECT DISTINCT memo FROM orders LIMIT 25000',
    'SELECT memo, count(*) FROM orders GROUP BY memo LIMIT 25000 OFFSET 25000',
  ]);
});

describe('joins are on declared keys, and ON holds nothing else between columns', () => {
  const ALIAS: Record<string, string> = { customers: 'c', orders: 'o', support_metrics: 's', daily_revenue: 'd' };
  const side = (key: string) => {
    const [table, column] = key.split('.') as [string, string];
    return { table, alias: ALIAS[table]!, column: `${ALIAS[table]!}.${column}` };
  };
  const on = (condition: string) => `SELECT c.id FROM customers c JOIN orders o ON ${condition}`;
  const keyed = (rest: string) => on(`o.customer_id = c.id AND ${rest}`);

  it('has exactly these pairs', () => {
    expect(JOIN_KEYS).toEqual([
      ['orders.customer_id', 'customers.id'],
      ['support_metrics.customer_id', 'customers.id'],
      ['orders.customer_id', 'support_metrics.customer_id'],
      ['customers.region', 'daily_revenue.region'],
    ]);
  });

  it.each(JOIN_KEYS)('joins %s to %s, whichever side is written or joined first', async (left, right) => {
    const [a, b] = [side(left), side(right)];
    for (const [first, second] of [[a, b], [b, a]] as const) {
      for (const condition of [`${a.column} = ${b.column}`, `${b.column} = ${a.column}`]) {
        const sql = `SELECT 1 FROM ${first.table} ${first.alias} LEFT JOIN ${second.table} ${second.alias} ON ${condition}`;
        expect(await run(sql), sql).toContain('gk_guarded');
      }
    }
  });

  it('review F2: the duplicated heavy join, and each half of it alone', async () => {
    expect(await run(DUPLICATED_HEAVY_JOIN)).toBe(REJECTED);
    const two = 'SELECT count(o.memo) FROM orders o JOIN support_metrics s ON s.customer_id = o.customer_id';
    expect(await run(two)).toContain('gk_guarded');
    // Predicates of one side in ON, on a declared key.
    expect(await run(`${two} AND nullif(o.id,0)=o.id AND nullif(s.id,0)=s.id`)).toBe(REJECTED);
    // A key that is not declared, with nothing else in ON.
    expect(await run(`${two} JOIN daily_revenue d ON d.order_count = o.customer_id`)).toBe(REJECTED);
  });

  rejects([
    // Equalities of columns that are not a declared pair.
    on('o.id = c.id'),
    on('o.amount_cents = c.id'),
    on('o.memo = c.name'),
    'SELECT 1 FROM orders o JOIN daily_revenue d ON d.order_count = o.customer_id',
    'SELECT 1 FROM orders o JOIN support_metrics s ON s.id = o.id',
    'SELECT 1 FROM customers c JOIN daily_revenue d ON d.region = c.name',
    // A second condition between columns, a declared pair included.
    keyed('o.id > c.id'),
    keyed('o.status = c.region'),
    keyed('c.id = o.customer_id'),
    'SELECT 1 FROM customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics s ON s.customer_id = c.id AND s.customer_id = o.customer_id',
    // Only a comparison of a plain qualified column with a literal or parameter.
    keyed('nullif(o.id,0)=o.id'),
    keyed('nullif(o.id,0) = 1'),
    keyed('o.id + 0 = 1'),
    keyed('lower(o.memo) = \'a\''),
    keyed('o.id::text = \'1\''),
    keyed('amount_cents > 0'),
    keyed('o.id = 1 + 0'),
    keyed('o.id = 1::int::int'),
    keyed('o.memo IS NOT NULL'),
    keyed('o.id IN (1, 2)'),
    keyed('o.id BETWEEN 1 AND 2'),
    keyed("o.memo LIKE 'a%'"),
    keyed('(o.id > 0 OR o.id < 5)'),
    keyed('NOT (o.id > 0)'),
    keyed('true'),
    keyed('1 = 1'),
    keyed('coalesce(o.id > 0, true)'),
  ]);

  accepts([
    keyed("o.status = 'paid' AND o.amount_cents >= 1 AND 5 < o.id AND c.region <> 'x'"),
    [keyed('o.status = $1 AND o.ordered_at > $2::date'), 2],
    keyed("c.signed_up <= '2026-01-01'::date"),
  ]);
});

describe('BETWEEN evaluates its left operand twice', () => {
  const terms = (n: number, make: string) => times(n, () => make).join(' AND ');

  it.each(['lower(memo)', 'memo::text', "coalesce(upper(memo), 'x')"])('counts %s twice', async (operand) => {
    for (const not of ['', 'NOT ']) {
      const term = `${operand} ${not}BETWEEN 'a' AND 'b'`;
      await bound(MAX_SCALAR_CALLS / 2, (n) => `SELECT id FROM orders WHERE ${terms(n, term)}`);
    }
  });

  it('counts the bounds once', async () => {
    await bound(MAX_SCALAR_CALLS, (n) => `SELECT id FROM orders WHERE ${terms(n, "memo BETWEEN lower('A') AND 'b'")}`);
  });

  it('adds up with calls outside it', async () => {
    const between = terms(3, "lower(memo) BETWEEN 'a' AND 'b'");
    await bound(2, (n) => `SELECT id FROM orders WHERE ${between} AND ${terms(n, "upper(memo) = 'x'")}`);
  });
});
