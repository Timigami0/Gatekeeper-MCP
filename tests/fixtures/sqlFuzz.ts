/** A bounded, seeded SQL generator for the guard. No Math.random, so every run is the same. */

export interface FuzzCase {
  readonly sql: string;
  readonly params: number;
  /** Set when a construct the guard must refuse was put in: the name of that construct. */
  readonly bad?: string;
}

// Digits inside them, and nesting, which only the parser's own lexer reads correctly.
const COMMENTS = [' /* 5 */ ', ' /* /* */ 5 */ ', ' /* 7 /* 8 */ 9 */ ', ' -- 5\n ', ' --\n', '/**/'];
/** Strings and comments whole, so that nothing is put inside one. */
const TOKEN = /'(?:[^']|'')*'|--[^\n]*|::|<>|>=|<=|!=|\$\d+|[\w.]+|\S/g;

/** Puts comments in front of random tokens, which does not change what the statement means. */
function commented(sql: string, random: () => number): string {
  let out = '';
  let from = 0;
  for (const match of sql.matchAll(TOKEN)) {
    if (random() >= 0.15) continue;
    out += sql.slice(from, match.index) + COMMENTS[Math.floor(random() * COMMENTS.length)]!;
    from = match.index;
  }
  return out + sql.slice(from);
}

/** mulberry32 */
export function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Source {
  readonly from: string;
  readonly ints: readonly string[];
  readonly texts: readonly string[];
  readonly times: readonly string[];
}

const SOURCES: readonly Source[] = [
  { from: 'orders', ints: ['id', 'customer_id', 'amount_cents'], texts: ['status', 'memo'], times: ['ordered_at'] },
  { from: 'analytics.customers c', ints: ['c.id'], texts: ['c.name', 'notes'], times: ['signed_up'] },
  { from: 'daily_revenue', ints: ['revenue_cents', 'order_count'], texts: ['region', 'annotation'], times: ['day'] },
  {
    from: 'customers c JOIN orders o ON o.customer_id = c.id',
    ints: ['c.id', 'o.id', 'amount_cents'],
    texts: ['c.name', 'memo'],
    times: ['ordered_at', 'signed_up'],
  },
  {
    from: 'customers c LEFT JOIN orders o ON c.id = o.customer_id LEFT JOIN support_metrics s ON s.customer_id = c.id',
    ints: ['o.id', 's.id', 'response_minutes'],
    texts: ['subject', 's.comment', 'c.region'],
    times: ['recorded_at'],
  },
];

const BAD_FROM: readonly [string, string][] = [
  ['comma join', 'orders o, customers c'],
  ['cross join', 'orders o CROSS JOIN customers c'],
  ['join on true', 'orders o JOIN customers c ON true'],
  ['self join', 'orders o JOIN orders c ON o.id = c.id'],
  ['duplicate alias', 'customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics o ON o.id = c.id'],
  ['three joins', 'customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics s ON s.customer_id = c.id JOIN daily_revenue d ON d.region = c.region'],
  ['subquery in from', '(SELECT * FROM orders) o'],
  ['lateral', 'customers c, LATERAL (SELECT * FROM orders) o'],
  ['catalog', 'pg_class'],
];

/** Conditions between columns, or computed from them: none belongs in ON. */
const BAD_ON: readonly string[] = [
  'nullif(o.id, 0) = o.id', 'o.id > c.id', 'c.name <> o.status', 'o.amount_cents + 0 > 1', "lower(o.memo) = 'x'",
  'o.memo IS NOT NULL', 'c.id = o.customer_id', "o.status IN ('paid')", 'o.id = o.id',
];
/** A key of the join sources, and a column pair that is not one. */
const BAD_KEYS: readonly [string, string][] = [
  ['o.customer_id = c.id', 'o.id = c.id'],
  ['c.id = o.customer_id', 'c.id = o.id'],
  ['s.customer_id = c.id', 's.id = c.id'],
  ['o.customer_id = c.id', 'o.amount_cents = c.id'],
];
/** Above the bound, or not a plain literal, so refused in a sorted statement. */
const BAD_SORTED_LIMITS: readonly string[] = [
  'LIMIT 1001', 'LIMIT 25000', 'OFFSET 25000', 'LIMIT 600 OFFSET 600', 'LIMIT 99999999999', 'LIMIT NULL', 'LIMIT ALL',
  'LIMIT 10::int', 'LIMIT 10 OFFSET $', 'LIMIT $',
];

export function generator(seed: number): () => FuzzCase {
  const random = prng(seed);
  const int = (n: number) => Math.floor(random() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const some = <T>(max: number, make: () => T): T[] => Array.from({ length: 1 + int(max) }, make);

  return () => {
    // Joins more often than single tables: grouped joins are where memory multiplies.
    const source = pick([...SOURCES, SOURCES[3]!, SOURCES[4]!]);
    let params = 0;
    const param = () => `$${(params += 1)}`;
    const deeper = 0.45;

    const number = (depth: number): string => {
      if (depth > 3 || random() > deeper) {
        return pick([...source.ints, ...source.ints, String(int(1000)), '1.5', '999999999999999999']);
      }
      return pick([
        () => `${number(depth + 1)} ${pick(['+', '-', '*', '/', '%'])} ${number(depth + 1)}`,
        () => `(${number(depth + 1)})`,
        () => `coalesce(${number(depth + 1)}, ${number(depth + 1)})`,
        () => `nullif(${number(depth + 1)}, 0)`,
        () => `CASE WHEN ${bool(depth + 1)} THEN ${number(depth + 1)} ELSE ${number(depth + 1)} END`,
        () => `length(${string(depth + 1)})`,
        () => `${pick(source.texts)}::${pick(['int', 'int2', 'int8'])}`,
      ])();
    };
    const string = (depth: number): string => {
      if (depth > 3 || random() > deeper) return pick([...source.texts, ...source.texts, "'paid'", "'é a'"]);
      return pick([
        () => `lower(${string(depth + 1)})`,
        () => `upper(${string(depth + 1)})`,
        () => `coalesce(${string(depth + 1)}, '')`,
        () => `${number(depth + 1)}::text`,
      ])();
    };
    const bool = (depth: number): string => {
      const compare = () => pick(['=', '<>', '<', '>=']);
      if (depth > 3 || random() > deeper) {
        return pick([
          () => `${pick(source.texts)}::${pick(['date', 'timestamp', 'timestamptz'])} ${compare()} '2026-01-01'`,
          () => `${pick(source.texts)}::bool`,
          () => `${pick(source.ints)} ${compare()} ${int(100)}`,
          () => `${pick(source.texts)} IS ${pick(['', 'NOT '])}NULL`,
          () => `${pick(source.times)} > '2026-01-01'`,
          () => `${pick(source.ints)} ${compare()} ${param()}`,
        ])();
      }
      return pick([
        () => `${bool(depth + 1)} ${pick(['AND', 'OR'])} ${bool(depth + 1)}`,
        () => `NOT (${bool(depth + 1)})`,
        () => `${number(depth + 1)} ${compare()} ${number(depth + 1)}`,
        () => `${string(depth + 1)} ${compare()} ${string(depth + 1)}`,
        () => `${number(depth + 1)} BETWEEN ${int(10)} AND ${number(depth + 1)}`,
        () => `${string(depth + 1)} IN (${some(4, () => "'open'").join(', ')})`,
        () => `${string(depth + 1)} ${pick(['LIKE', 'NOT ILIKE'])} '${pick(['a%', '%a%a%', '_b'])}'`,
      ])();
    };

    const aggregate = random() < 0.4;
    const group = aggregate && random() < 0.6 ? pick(source.texts) : undefined;
    const target = (i: number): string => {
      if (!aggregate) return `${pick([number, string, bool])(0)} AS t${i}`;
      return `${pick([
        () => 'count(*)',
        () => `count(DISTINCT ${pick(source.texts)})`,
        () => `sum(${number(1)})`,
        () => `avg(${number(1)})`,
        () => `min(${pick(source.times)})`,
        () => `max(${pick(source.ints)})`,
        () => `max(length(${pick(source.texts)}))`,
        () => `sum(${pick(source.ints)}) FILTER (WHERE ${bool(2)}) / 100`,
      ])()} AS t${i}`;
    };

    const targets = some(4, () => 0).map((_, i) => target(i));
    if (group !== undefined) targets.push(`${group} AS g`);
    let from = source.from;
    const where = random() < 0.6 ? bool(0) : undefined;
    const joined = from.includes(' JOIN ');
    // Comparisons with a literal or parameter may stand beside the key.
    if (joined && random() < 0.3) {
      from += ` AND ${pick([
        () => `c.id > ${int(5)}`,
        () => `o.amount_cents >= ${int(100)}`,
        () => `'paid' = o.status`,
        () => `o.status <> ${param()}`,
        () => `c.signed_up <= '2026-01-01'::date`,
      ])()}`;
    }
    const tail: string[] = [];
    if (group !== undefined) tail.push('GROUP BY g');
    if (random() < 0.3) tail.push(`ORDER BY ${group === undefined && aggregate ? '1' : pick(['1', group ?? 't0'])} DESC`);
    const sorted = tail.some((part) => part.startsWith('ORDER BY'));
    if (random() < 0.3) tail.push(`LIMIT ${pick([int(50), int(50), 950])}`);
    if (random() < 0.1) tail.push(`OFFSET ${int(50)}`);
    // Without ORDER BY the size of LIMIT does not matter.
    if (!sorted && !tail.some((part) => part.startsWith('LIMIT')) && random() < 0.1) tail.push('LIMIT 25000');
    const trailer = random() < 0.1 ? [pick(['-- note', ';'])] : [];

    let prefix = '';
    let suffix = '';
    let bad: string | undefined;
    if (random() < 0.35) {
      // Signs and comments in front of a literal, which moves where its location points.
      const sign = pick(['', '-', '- ', '- - ', '+', '-(']);
      const signed = `${sign}${pick(['', ...COMMENTS])}1e65000${sign === '-(' ? ')' : ''}`;
      const wide = pick([signed, signed, "CAST(-/* /* */ 5 */ 1e65000 AS numeric)", '1e65000', "'1e65000'::numeric", `${pick(source.texts)}::numeric`, `${'9'.repeat(19 + int(60))}`]);
      const chain = (n: number) => Array.from({ length: n }, () => pick(source.ints)).join(pick([' * ', ' / ']));
      const mutate = pick<[string, () => void]>([
        ['wide literal', () => targets.push(`${wide} AS w`)],
        ['commented wide literal', () => targets.push(`-${pick(COMMENTS)}1e65000 AS w`)],
        ['wide literal in arithmetic', () => targets.push(`avg(${pick(source.ints)}) * ${wide} AS w`)],
        ['implicit numeric string', () => targets.push(`sum(${pick(source.ints)}) * '1e65000' AS w`)],
        ['numeric parameter', () => targets.push(`sum(${pick(source.ints)}) * ${param()} AS w`)],
        ['multiplication chain', () => targets.push(`${chain(6 + int(40))} AS w`)],
        ['power', () => targets.push(`${pick(source.ints)} ^ ${int(1000)} AS w`)],
        ['subquery target', () => targets.push('(SELECT max(id) FROM orders) AS w')],
        ['subquery predicate', () => (suffix = ' HAVING EXISTS (SELECT 1 FROM customers)')],
        ['cte', () => (prefix = pick(['WITH x AS (SELECT 1) ', 'WITH x AS MATERIALIZED (SELECT 1) ', 'WITH RECURSIVE x AS NOT MATERIALIZED (SELECT 1) ']))],
        ['many aggregates', () => targets.push(...Array.from({ length: 11 }, (_, i) => `count(DISTINCT ${source.ints[0]}) AS m${i}`))],
        ['text aggregate', () => targets.push(`${pick(['max', 'min'])}(${pick([...source.texts, `coalesce(${pick(source.texts)}, 'z')`, `lower(${pick(source.texts)})`])}) AS w`)],
        ['sorted text copy', () => {
          targets.push(`${pick(['lower', 'upper'])}(${pick(source.texts)}) AS w`);
          if (!tail.some((part) => part.startsWith('ORDER BY'))) tail.splice(group === undefined ? 0 : 1, 0, 'ORDER BY 1');
        }],
        ['set operation', () => (suffix = ' UNION SELECT 1')],
        ['whole row', () => targets.push(`${pick(['orders', 'c'])}::text AS w`)],
        ['function', () => targets.push(`repeat(${pick(source.texts)}, 1000000) AS w`)],
        ['from', () => ([bad, from] = pick(BAD_FROM))],
        ['large sorted limit', () => {
          const clauses = tail.filter((part) => !/^(LIMIT|OFFSET|ORDER BY)/.test(part));
          const limit = pick(BAD_SORTED_LIMITS).replace('$', () => param());
          tail.splice(0, tail.length, ...clauses, 'ORDER BY 1', limit);
        }],
        // The two below keep every column in scope, so that only the ON clause is at fault.
        ['predicate in ON', () => {
          if (!joined) from = SOURCES[3]!.from;
          from += ` AND ${pick(BAD_ON)}`;
        }],
        ['undeclared join key', () => {
          if (!joined) from = SOURCES[3]!.from;
          const [key, other] = pick(BAD_KEYS.filter(([key]) => from.includes(key)));
          from = from.replace(key, other);
        }],
      ]);
      bad = mutate[0];
      mutate[1]();
    }
    const statement = [
      `${prefix}SELECT ${targets.join(', ')} FROM ${from}`,
      ...(where === undefined ? [] : [`WHERE ${where}`]),
      // A HAVING or UNION mutation has to come before ORDER BY.
      ...(suffix === '' ? tail : [...(group === undefined ? [] : ['GROUP BY g']), suffix.trim()]),
      ...trailer,
    ].join(' ');
    const sql = random() < 0.4 ? commented(statement, random) : statement;
    return { sql, params, ...(bad === undefined ? {} : { bad }) };
  };
}

/** A small random edit of a statement: the result may or may not be valid. */
export function mutator(seed: number): (sql: string) => string {
  const random = prng(seed);
  const int = (n: number) => Math.floor(random() * n);
  const FRAGMENTS = [
    '(', ')', ',', ' x ', ' * ', "'", '::numeric', ' CROSS JOIN orders ', ' SELECT ', ' WITH ', ' e9', '999999999999',
    ' || ', ' ^ ', ' BETWEEN 1 AND 2 ', '.*', ' orders ', ' FROM ', '$1', ' --', ';', ' ON true ', ' LATERAL ',
  ];
  return (sql) => {
    const at = int(sql.length + 1);
    switch (int(3)) {
      case 0:
        return sql.slice(0, at) + FRAGMENTS[int(FRAGMENTS.length)] + sql.slice(at);
      case 1:
        return sql.slice(0, at) + sql.slice(at + 1 + int(6));
      default:
        return sql.slice(0, at) + sql.slice(at, at + 1 + int(20)) + sql.slice(at);
    }
  };
}
