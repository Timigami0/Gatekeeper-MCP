import { describe, expect, it } from 'vitest';
import {
  MAX_COLUMNS,
  MAX_CTES,
  MAX_DEPTH,
  MAX_FROM_ITEMS,
  MAX_SELECTS,
  SqlGuardError,
  guardSql,
} from '../../src/policy/sqlGuard.js';

/** The outcome of the guard: the wrapped statement, or the error code. */
const run = (sql: string, params = 0, cap = 50) =>
  guardSql(sql, params, cap).catch((error: unknown) => {
    expect(error).toBeInstanceOf(SqlGuardError);
    expect((error as Error).message).toBe('SQL_GUARD_REJECTED');
    expect((error as { cause?: unknown }).cause).toBeUndefined();
    return (error as SqlGuardError).code;
  });

const rejects = (cases: string[]) =>
  it.each(cases)('rejects: %s', async (sql) => {
    expect(await run(sql)).toBe('SQL_GUARD_REJECTED');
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
    "INSERT INTO analytics.orders (id) VALUES (999)",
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
    'VALUES (1)',
    'SELECT * INTO stolen FROM analytics.orders',
    'SELECT * FROM analytics.orders FOR UPDATE',
    'SELECT * FROM analytics.orders FOR SHARE',
    'SELECT * FROM (SELECT * FROM analytics.orders FOR KEY SHARE) AS s',
    'WITH a AS (SELECT * FROM analytics.orders FOR NO KEY UPDATE) SELECT * FROM a',
    'SELECT 1 UNION SELECT id FROM analytics.orders FOR UPDATE',
    'SELECT 1; SELECT 2',
    'SELECT 1; DROP TABLE analytics.orders',
    'SELECT 1 -- x\n; DROP TABLE analytics.orders',
    'WITH d AS (DELETE FROM analytics.orders RETURNING *) SELECT * FROM d',
    "WITH i AS (INSERT INTO analytics.orders (id) VALUES (1) RETURNING id) SELECT * FROM i",
    'WITH u AS (UPDATE analytics.orders SET memo = NULL RETURNING *) SELECT * FROM u',
    'WITH RECURSIVE r AS (SELECT 1) SELECT * FROM r',
  ]);
});

describe('mcp05_sql_guard_rejected: relations and CTE scope', () => {
  rejects([
    'SELECT * FROM pg_class',
    'SELECT * FROM pg_catalog.pg_class',
    'SELECT * FROM information_schema.tables',
    'SELECT * FROM public.orders',
    'SELECT * FROM other.analytics.orders',
    'SELECT * FROM pg_authid',
    'SELECT * FROM "Orders"',
    'SELECT * FROM analytics.orders, pg_roles',
    'SELECT * FROM analytics.orders o JOIN pg_roles r ON true',
    'SELECT (SELECT rolname FROM pg_roles LIMIT 1)',
    'SELECT 1 WHERE EXISTS (SELECT 1 FROM pg_roles)',
    'SELECT 1 FROM analytics.orders WHERE id IN (SELECT oid FROM pg_class)',
    'SELECT * FROM (SELECT * FROM pg_settings) AS s',
    'SELECT 1 UNION SELECT oid FROM pg_class',
    'SELECT count(*) FROM analytics.orders ORDER BY (SELECT relname FROM pg_class LIMIT 1)',
    'SELECT CASE WHEN true THEN (SELECT usename FROM pg_user) END',
    // A CTE body does not see its own name, so that name is the real relation.
    'WITH pg_authid AS (SELECT * FROM pg_authid) SELECT * FROM pg_authid',
    // A CTE of one arm is not visible in the other.
    '(WITH pg_roles AS (SELECT 1) SELECT * FROM pg_roles) UNION SELECT 1 FROM pg_roles',
    'SELECT 1 UNION (WITH pg_roles AS (SELECT 1) SELECT * FROM pg_roles) UNION SELECT oid FROM pg_roles',
    // A later CTE is not visible to an earlier one.
    'WITH a AS (SELECT * FROM pg_roles), pg_roles AS (SELECT 1) SELECT * FROM a',
    // A CTE of an inner query does not reach outside it.
    'SELECT * FROM (WITH pg_roles AS (SELECT 1) SELECT * FROM pg_roles) s, pg_roles',
    // A schema-qualified name is never a CTE.
    'WITH orders AS (SELECT 1) SELECT * FROM public.orders',
    'WITH pg_class AS (SELECT 1) SELECT * FROM pg_catalog.pg_class',
  ]);
});

describe('mcp05_sql_guard_rejected: functions, operators and syntax', () => {
  rejects([
    "SELECT set_config('transaction_read_only', 'off', true)",
    "SELECT current_setting('server_version')",
    "SELECT pg_read_file('/etc/passwd')",
    'SELECT pg_sleep(10)',
    "SELECT pg_sleep_for('10 seconds')",
    'SELECT pg_sleep_until(now())',
    'SELECT pg_catalog.pg_sleep(1)',
    'SELECT pg_cancel_backend(1)',
    'SELECT pg_terminate_backend(1)',
    'SELECT pg_advisory_lock(1)',
    "SELECT query_to_xml('select 1', true, true, '')",
    'SELECT * FROM generate_series(1, 1000000000)',
    'SELECT generate_series(1, 1000000000)',
    "SELECT * FROM dblink('x', 'select 1') AS t(a int)",
    'SELECT lo_create(0)',
    "SELECT lo_from_bytea(0, 'x')",
    "SELECT lo_export(1, '/tmp/x')",
    "SELECT repeat('a', 100000000)",
    "SELECT lpad('a', 100000000)",
    "SELECT rpad('a', 100000000)",
    "SELECT format('%100000000s', 'a')",
    "SELECT concat('a', 'b')",
    "SELECT replace('aaa', 'a', 'aaaa')",
    "SELECT 'a' || 'b'",
    'SELECT string_agg(memo, memo) FROM analytics.orders',
    'SELECT array_agg(memo) FROM analytics.orders',
    'SELECT version()',
    "SELECT nextval('s')",
    'SELECT unnest(array[1,2])',
    "SELECT pg_catalog.btrim('a')",
    "SELECT pg_catalog.lower('a')",
    'SELECT public.lower(name) FROM analytics.customers',
    // Attribute notation calls a function on the row.
    'SELECT c.pg_column_size FROM analytics.customers c',
    'SELECT c.to_json FROM analytics.customers AS c(id, to_json)',
    'SELECT analytics.customers.row_to_json FROM analytics.customers',
    'SELECT (c).pg_typeof FROM analytics.customers c',
    'SELECT current_user',
    'SELECT session_user',
    'SELECT current_schema',
    'SELECT current_date',
    'SELECT user',
    "SELECT 'a' ~ '(a+)+'",
    "SELECT 'a' SIMILAR TO 'a'",
    'SELECT 2 ^ 1000000',
    'SELECT 1 OPERATOR(pg_catalog.=) 1',
    'SELECT @ 1',
    'SELECT 1 = ANY(array[1])',
    'SELECT array[1]',
    'SELECT row(1, 2)',
    'SELECT name COLLATE "C" FROM analytics.customers',
    'SELECT count(*) OVER () FROM analytics.orders',
    'SELECT * FROM analytics.orders TABLESAMPLE system(1)',
    'SELECT count(*) FROM analytics.orders GROUP BY CUBE (status)',
    'SELECT * FROM analytics.orders FETCH FIRST 1 ROW WITH TIES',
    "SELECT B'1'",
    "SELECT xmlelement(name x)",
    "SELECT JSON_EXISTS('{}'::jsonb, '$.a')",
  ]);
});

describe('mcp05_sql_guard_rejected: whole-row values, which grow exponentially when nested', () => {
  rejects([
    'SELECT c FROM customers c',
    'SELECT customers FROM analytics.customers',
    'SELECT length(c::text) FROM customers c',
    'SELECT c.*::text FROM customers c',
    'SELECT coalesce(c.*) FROM customers c',
    'SELECT count(c.*) FROM customers c',
    'SELECT id FROM customers c WHERE c.* IS NOT NULL',
    'SELECT x FROM (SELECT 1 AS id) x',
    'WITH t AS (SELECT 1 AS id) SELECT t FROM t',
    'SELECT j FROM (orders JOIN customers USING (id)) j',
    'SELECT t1 FROM (SELECT t0 AS l, t0 AS r FROM (SELECT 1 AS v) t0) t1',
    // The name is collected wherever it is declared, also after the use.
    'SELECT (SELECT c) FROM customers c',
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
    expect(await run(sql, count)).toBe('SQL_GUARD_REJECTED');
  });

  it('accepts exactly $1..$N, repeated or not', async () => {
    expect(await run('SELECT $2, $1, $1', 2)).toContain('SELECT $2, $1, $1');
  });
});

/** A chain of `levels` queries, each using the column of the one before `copies` times. */
function chain(form: 'subquery' | 'cte', levels: number, copies: number): string {
  const times = Array<string>(copies).fill('x').join('+');
  if (form === 'subquery') {
    let sql = 'SELECT id AS x FROM orders';
    for (let n = 1; n <= levels; n += 1) sql = `SELECT ${times} AS x FROM (${sql}) s${n}`;
    return sql;
  }
  let sql = 'WITH a0 AS (SELECT id AS x FROM orders)';
  for (let n = 1; n <= levels; n += 1) sql += `, a${n} AS (SELECT ${times} AS x FROM a${n - 1})`;
  return `${sql} SELECT x FROM a${levels}`;
}

const nest = (levels: number, wrap: (inner: string) => string): string => {
  let expression = 'id > 0';
  for (let n = 0; n < levels; n += 1) expression = wrap(expression);
  return `SELECT 1 FROM orders WHERE ${expression}`;
};

describe('planner and parser expansion', () => {
  // Each of these ran a PostgreSQL 16 backend out of memory, or was on the way to it.
  it.each([
    ['nested subqueries', chain('subquery', 6, 10)],
    ['single-use CTEs', chain('cte', 6, 10)],
    ['one reference per level, many levels of two', chain('subquery', 11, 3)],
    ['nested BETWEEN', nest(16, (e) => `(${e}) BETWEEN false AND true`)],
    ['nested NOT BETWEEN', nest(16, (e) => `(${e}) NOT BETWEEN false AND true`)],
    ['nested IN', nest(9, (e) => `(${e}) IN (id > 1, id > 2, id > 3, id > 4)`)],
    ['through a set operation', `SELECT y+y+y+y+y+y+y+y+y+y FROM (${chain('subquery', 3, 10)} UNION SELECT 1) u(y)`],
    ['through scalar subqueries', chain('subquery', 5, 10).replace('SELECT id AS x', 'SELECT (SELECT id) AS x')],
    ['through a full join', 'SELECT 1 FROM (SELECT ' + 'id+'.repeat(60) + 'id AS i FROM orders) a FULL JOIN (SELECT id AS i FROM orders) b USING (i) WHERE ' + Array<string>(100).fill('i > 0').join(' AND ')],
  ])('rejects %s', async (_label, sql) => {
    expect(sql.length).toBeLessThanOrEqual(2000);
    expect(await run(sql)).toBe('SQL_GUARD_REJECTED');
  });

  it('rejects NOT MATERIALIZED, which forces a CTE to be copied', async () => {
    expect(await run('WITH a AS NOT MATERIALIZED (SELECT 1) SELECT * FROM a')).toBe('SQL_GUARD_REJECTED');
    expect(await run('WITH a AS MATERIALIZED (SELECT 1) SELECT * FROM a')).toContain('MATERIALIZED');
  });

  it('accepts ordinary layering', async () => {
    for (const sql of [chain('subquery', 3, 4), chain('cte', 3, 4), nest(3, (e) => `(${e}) BETWEEN false AND true`)]) {
      expect(await run(sql)).toContain('gk_guarded');
    }
  });
});

describe('statement-wide caps', () => {
  const tables = (n: number) => Array.from({ length: n }, (_, i) => `orders o${i}`);

  it.each([
    ['a list', (n: number) => `SELECT 1 FROM ${tables(n).join(', ')}`],
    ['joins', (n: number) => `SELECT 1 FROM ${tables(n).join(' CROSS JOIN ')}`],
    ['subqueries', (n: number) => `SELECT 1 FROM ${tables(n - 2).join(', ')}, (SELECT 1 FROM orders) s`],
    ['sublinks', (n: number) => `SELECT (SELECT 1 FROM orders LIMIT 1) FROM ${tables(n - 1).join(', ')}`],
    [
      'CTE references',
      (n: number) => `WITH c AS (SELECT 1 FROM orders) SELECT 1 FROM ${Array.from({ length: n - 1 }, (_, i) => `c c${i}`).join(', ')}`,
    ],
  ])('caps FROM entries, counted across %s', async (_label, sql) => {
    expect(await run(sql(MAX_FROM_ITEMS))).toContain('gk_guarded');
    expect(await run(sql(MAX_FROM_ITEMS + 1))).toBe('SQL_GUARD_REJECTED');
  });

  it('caps CTEs, also when they are spread over subqueries', async () => {
    const ctes = (n: number) => Array.from({ length: n }, (_, i) => `c${i} AS (SELECT 1)`).join(', ');
    expect(await run(`WITH ${ctes(MAX_CTES)} SELECT 1`)).toContain('gk_guarded');
    expect(await run(`WITH ${ctes(MAX_CTES + 1)} SELECT 1`)).toBe('SQL_GUARD_REJECTED');
    expect(await run(`WITH ${ctes(MAX_CTES)} SELECT * FROM (WITH z AS (SELECT 1) SELECT 1) s`)).toBe(
      'SQL_GUARD_REJECTED',
    );
  });

  it('caps SELECTs, set operation arms included', async () => {
    // The set operations themselves are SELECT nodes too: n arms make 2n - 1.
    const arms = (n: number) => Array<string>(n).fill('SELECT 1').join(' UNION ALL ');
    expect(await run(arms(MAX_SELECTS / 2))).toContain('gk_guarded');
    expect(await run(arms(MAX_SELECTS / 2 + 1))).toBe('SQL_GUARD_REJECTED');
  });
});

describe('result column cap', () => {
  const columns = (n: number) => Array.from({ length: n }, (_, i) => `1 AS c${i}`).join(', ');
  // customers 5, orders 6
  const customers = (n: number) => Array.from({ length: n }, (_, i) => `customers c${i}`).join(', ');

  it('counts written columns', async () => {
    expect(await run(`SELECT ${columns(MAX_COLUMNS)}`)).toContain('gk_guarded');
    expect(await run(`SELECT ${columns(MAX_COLUMNS + 1)}`)).toBe('SQL_GUARD_REJECTED');
  });

  it.each([
    `SELECT * FROM ${customers(12)}, orders o`,
    `SELECT * FROM ${Array.from({ length: 11 }, (_, i) => `orders o${i}`).join(', ')}`,
    'SELECT *, * , *, *, *, *, *, *, *, *, *, *, * FROM customers',
    'SELECT c.*, c.*, c.*, c.*, c.*, c.*, c.*, c.*, c.*, c.*, c.*, c.*, c.* FROM customers c',
    `SELECT j.*, j.*, j.*, j.*, j.*, j.* FROM (orders CROSS JOIN customers) AS j`,
    `SELECT * FROM (SELECT ${columns(33)}) a, (SELECT ${columns(32)}) b`,
    `WITH w AS (SELECT ${columns(33)}) SELECT * FROM w x, w y`,
    `SELECT (SELECT 1), s.*, s.* FROM (SELECT ${columns(32)}) s`,
  ])('counts what * expands to: %s', async (sql) => {
    expect(await run(sql)).toBe('SQL_GUARD_REJECTED');
  });

  it('accepts * up to the cap', async () => {
    expect(await run(`SELECT * FROM (SELECT ${columns(32)}) a, (SELECT ${columns(32)}) b`)).toContain('gk_guarded');
    expect(await run('SELECT c.*, o.*, c.id FROM customers c JOIN orders o ON o.customer_id = c.id')).toContain('gk_guarded');
  });
});

describe('system columns and regular expressions', () => {
  rejects([
    ...['tableoid', 'ctid', 'xmin', 'xmax', 'cmin', 'cmax'].flatMap((name) => [
      `SELECT ${name} FROM orders`,
      `SELECT o.${name} FROM orders o`,
    ]),
    "SELECT id FROM orders WHERE tableoid = '1'",
    'SELECT id FROM orders ORDER BY ctid',
    'SELECT id FROM orders ORDER BY xmin::text',
    'SELECT count(*) FROM orders GROUP BY xmin',
    'SELECT id AS xmin FROM orders WHERE xmin IS NULL',
    'SELECT * FROM orders a JOIN orders b USING (xmin)',
    "SELECT substring(name, '(x+)+y') FROM customers",
    "SELECT substring(name from '(x+)+y') FROM customers",
    'SELECT substring(name, $1) FROM customers',
    "SELECT substring(name from 'a#\"b#\"c' for '#') FROM customers",
    "SELECT substring(name similar 'a' escape '#') FROM customers",
    'SELECT substring(name from 1 for id) FROM customers',
    'SELECT substring(name) FROM customers',
  ]);

  it('keeps output aliases and positional substring', async () => {
    for (const sql of [
      'SELECT id AS xmin FROM orders ORDER BY xmin',
      'SELECT id AS ctid FROM orders',
      'SELECT substring(name, 1), substring(name, 1, 2), substring(name from 0 for 3) FROM customers',
      'SELECT substr(name, 1, 2) FROM customers',
    ]) {
      expect(await run(sql), sql).toContain('gk_guarded');
    }
  });
});

describe('size bounds', () => {
  it('rejects deep nesting, and keeps working afterwards', async () => {
    const nested = (levels: number) => `SELECT ${'abs('.repeat(levels)}1${')'.repeat(levels)}`;
    expect(await run(nested(MAX_DEPTH))).toBe('SQL_GUARD_REJECTED');
    expect(await run(nested(10))).toContain('abs(');
    expect(await run(`SELECT ${'('.repeat(50_000)}1${')'.repeat(50_000)}`)).toBe('SQL_GUARD_REJECTED');
    expect(await run('SELECT 1')).toContain('SELECT 1');
  });

  it('rejects a very large tree', async () => {
    expect(await run(`SELECT ${'1,'.repeat(3000)}1`)).toBe('SQL_GUARD_REJECTED');
  });
});

describe('allowed queries', () => {
  it.each([
    'SELECT 1',
    'SELECT * FROM analytics.customers',
    'SELECT * FROM orders',
    'TABLE analytics.daily_revenue',
    'SELECT c.name, o.amount_cents FROM analytics.customers c JOIN analytics.orders AS o ON o.customer_id = c.id',
    'SELECT * FROM orders LEFT JOIN customers USING (id)',
    'SELECT analytics.orders.id FROM analytics.orders',
    'SELECT o.*, count(*) FROM orders o GROUP BY o.id',
    'SELECT status, count(*), sum(amount_cents), avg(amount_cents), min(id), max(id) FROM orders GROUP BY status HAVING count(*) > 1 ORDER BY 2 DESC NULLS LAST LIMIT 3 OFFSET 1',
    'SELECT count(DISTINCT customer_id) FILTER (WHERE amount_cents > 0) FROM orders',
    'SELECT DISTINCT region FROM customers',
    'SELECT DISTINCT ON (region) region, name FROM customers ORDER BY region',
    "SELECT lower(name), upper(name), length(name), trim(both ' ' from name), substring(name from 1 for 2), position('a' in name), extract(year from signed_up) FROM customers",
    "SELECT coalesce(memo, ''), nullif(status, 'x'), greatest(1, 2), least(1, 2), abs(-1), round(1.5), CASE WHEN id > 1 THEN 'a' ELSE 'b' END FROM orders",
    "SELECT * FROM orders WHERE status IN ('paid', 'open') AND memo LIKE 'a%' AND memo NOT ILIKE 'b%' AND id BETWEEN 1 AND 500 AND memo IS NOT NULL AND (id > 1) IS TRUE AND id IS DISTINCT FROM 3",
    "SELECT id::text, CAST(amount_cents AS numeric) * 2 / 100 % 7, ordered_at::date FROM orders WHERE ordered_at > date '2026-01-01' - interval '1 day'",
    'SELECT * FROM customers WHERE id IN (SELECT customer_id FROM orders) AND EXISTS (SELECT 1 FROM orders) AND id = ANY (SELECT customer_id FROM orders)',
    'WITH big AS (SELECT * FROM orders WHERE amount_cents > 100), top AS (SELECT * FROM big) SELECT * FROM top',
    'WITH orders AS (SELECT * FROM orders) SELECT * FROM orders',
    'WITH x AS (SELECT 1) SELECT * FROM (SELECT * FROM x) AS s',
    'SELECT id FROM customers UNION ALL SELECT id FROM orders INTERSECT SELECT id FROM orders EXCEPT SELECT 1',
    'SELECT * FROM customers c, LATERAL (SELECT * FROM orders o WHERE o.customer_id = c.id) AS s',
    'SELECT 1;',
    "SELECT 'a;b -- c'",
  ])('accepts: %s', async (sql) => {
    expect(await run(sql)).toContain('AS gk_guarded LIMIT 51');
  });

  it('wraps the statement so that a trailing comment or semicolon cannot escape the limit', async () => {
    const wrapped = (body: string) => `SELECT * FROM (\n${body}\n) AS gk_guarded LIMIT 8`;
    expect(await run('SELECT 1 -- note', 0, 7)).toBe(wrapped('SELECT 1 -- note'));
    expect(await run('SELECT 1; -- note', 0, 7)).toBe(wrapped('SELECT 1'));
    // Offsets are in bytes, not characters.
    expect(await run("SELECT 'é€😀' ; -- é", 0, 7)).toBe(wrapped("SELECT 'é€😀' "));
  });
});
