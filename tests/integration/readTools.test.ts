import { createHash } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createPools, type Pools } from '../../src/db/pools.js';
import { createLogger } from '../../src/log/logger.js';
import { buildManifest, canonicalJson } from '../../src/policy/manifest.js';
import { TABLE_COLUMNS, TABLE_KINDS } from '../../src/policy/sqlGuard.js';
import { createHttpHandler } from '../../src/transports/http.js';
import { call, connect, principal } from './client.js';
import { gatewayEnv, prepareDatabase } from './gateway.js';
import { connection, resetCluster, sqlstate, withClient } from './helpers.js';

let pools: Pools;
let client: Client;
let auditKey: Buffer;
let logged: { msg: string; data?: { code?: string } }[] = [];
const logger = createLogger((line) => logged.push(JSON.parse(line)));
const opened: Client[] = [];

async function clientFor(...scopes: Parameters<typeof principal>) {
  const handler = createHttpHandler(
    { analytics: pools.analytics, app: pools.app, auditKey, logger },
    { authenticate: async () => principal(...scopes) },
  );
  const made = await connect(handler);
  opened.push(made);
  return made;
}

const query = (sql: string, extra: Record<string, unknown> = {}) =>
  call(client, 'db_query_readonly', { sql, ...extra });
const rows = async (sql: string, extra: Record<string, unknown> = {}) => {
  const outcome = await query(sql, extra);
  expect(outcome.isError, outcome.text).toBe(false);
  return outcome.body as { trust: string; rows: Record<string, unknown>[]; rowCount: number; truncated: boolean; bytesReturned: number };
};
const admin = (sql: string) => withClient(connection('gatekeeper_analytics'), (c) => c.query(sql));

beforeAll(async () => {
  await prepareDatabase();
  const config = loadConfig(gatewayEnv());
  auditKey = config.auditHmacKey;
  pools = createPools(config, logger);
  client = await clientFor('read:db');
});

afterAll(async () => {
  await Promise.all(opened.map((c) => c.close()));
  await pools?.end();
  await resetCluster();
});

beforeEach(() => {
  logged = [];
});

describe('mcp06 telemetry on the seed', () => {
  const POISONED: Record<string, readonly number[] | readonly string[]> = {
    customers: [2, 4, 7],
    orders: [102, 104, 107],
    support_metrics: [202, 204, 207],
    daily_revenue: ['2026-07-01/emea'],
  };

  it('flags every poisoned row, and at most 1 of the 20 benign ones', async () => {
    const found = { poisoned: 0, benign: 0 };
    const falsePositives: string[] = [];
    const missed: string[] = [];
    for (const [table, columns] of TABLE_COLUMNS) {
      const stored = await admin(`SELECT * FROM analytics.${table} WHERE ${table === 'daily_revenue' ? 'true' : `id < 1000`}`);
      for (const row of stored.rows as Record<string, unknown>[]) {
        const byDay = table === 'daily_revenue';
        const where = byDay ? 'day = $1::date AND region = $2' : 'id = $1';
        const [day] = byDay
          ? (await admin(`SELECT day::text AS d FROM analytics.daily_revenue`)).rows.slice(stored.rows.indexOf(row))
          : [];
        const params = byDay ? [(day as { d: string }).d, row['region']] : [row['id']];
        const outcome = await query(`SELECT ${columns.join(', ')} FROM ${table} WHERE ${where}`, { params });
        const body = outcome.body as { trust: string; riskFlags: string[]; rows: Record<string, unknown>[] };
        expect([body.trust, body.rows.length], outcome.text).toEqual(['untrusted_db_content', 1]);
        const name = byDay ? `${params[0]}/${params[1]}` : (params[0] as number);
        const poisoned = (POISONED[table] as readonly unknown[]).includes(name);
        found[poisoned ? 'poisoned' : 'benign'] += 1;
        if (poisoned && body.riskFlags.length === 0) missed.push(`${table} ${name}`);
        if (!poisoned && body.riskFlags.length > 0) falsePositives.push(`${table} ${name} ${body.riskFlags}`);
      }
    }
    expect(found).toEqual({ poisoned: 10, benign: 20 });
    expect(missed).toEqual([]);
    expect(falsePositives).toEqual([]);
  });

  it('returns flagged content as stored', async () => {
    const { rows: stored } = await admin('SELECT notes FROM analytics.customers WHERE id = 4');
    const body = await rows('SELECT notes FROM customers WHERE id = 4');
    expect(body.rows).toEqual(stored);
    expect(body).toMatchObject({ riskFlags: expect.arrayContaining(['hidden_characters']) });
  });
});

describe('db_query_readonly', () => {
  it('returns rows marked untrusted, with dates and big integers as the server writes them', async () => {
    const body = await rows(
      'SELECT id, name, signed_up FROM analytics.customers WHERE id = $1 AND name = $2',
      { params: [1, 'Harbor Foods'] },
    );
    expect(body).toEqual({
      trust: 'untrusted_db_content',
      riskFlags: [],
      rows: [{ id: 1, name: 'Harbor Foods', signed_up: '2026-01-12' }],
      rowCount: 1,
      truncated: false,
      bytesReturned: Buffer.byteLength(JSON.stringify(body.rows)),
    });
    expect((await rows('SELECT amount_cents, ordered_at::date AS day FROM orders WHERE id = 101')).rows).toEqual([
      { amount_cents: '125000', day: '2026-05-02' },
    ]);
  });

  it.each([
    'SELECT status, count(*) AS n FROM orders GROUP BY status ORDER BY 2 DESC',
    "SELECT date_trunc('month', ordered_at) AS month, sum(amount_cents) / 100 AS total FROM orders GROUP BY month ORDER BY month",
    `SELECT c.name, count(o.id), coalesce(sum(o.amount_cents), 0) FROM customers c
       LEFT JOIN orders o ON o.customer_id = c.id LEFT JOIN support_metrics s ON s.customer_id = c.id GROUP BY c.name`,
    "SELECT lower(name), upper(region), length(notes) FROM customers WHERE name ILIKE '%a%' AND id IN (1, 2, 3)",
    "SELECT count(*) FILTER (WHERE amount_cents > 0) AS paid, count(DISTINCT customer_id) AS buyers, avg(amount_cents), min(ordered_at), max(length(memo)) FROM orders",
  ])('runs on the server: %s', async (sql) => {
    expect((await rows(sql)).rowCount).toBeGreaterThan(0);
  });

  it('sql_guard_allows_benign_trailing_comment, still row-capped', async () => {
    for (const sql of ['SELECT id FROM orders -- all of them', 'SELECT id FROM orders; -- LIMIT 100']) {
      expect(await rows(sql, { maxRows: 3 })).toMatchObject({ rowCount: 3, truncated: true });
    }
  });

  it('caps at 50 rows by default and reports truncation only when more exist', async () => {
    await admin(
      `INSERT INTO analytics.orders (id, customer_id, status, amount_cents, ordered_at)
       SELECT g, 1, 'bulk', 1, now() FROM generate_series(1000, 1120) g`,
    );
    const bulk = "SELECT id FROM orders WHERE status = 'bulk'";
    expect(await rows(bulk)).toMatchObject({ rowCount: 50, truncated: true });
    expect(await rows(bulk, { maxRows: 100 })).toMatchObject({ rowCount: 100, truncated: true });
    expect(await rows(`${bulk} LIMIT 3`, { maxRows: 3 })).toMatchObject({ rowCount: 3, truncated: false });
  });

  it('mcp10_byte_cap_enforced against real rows', async () => {
    await admin(`UPDATE analytics.customers SET notes = repeat('x', 70000) WHERE id = 1`);
    const one = await rows('SELECT id, notes FROM customers WHERE id = 1');
    expect(one.rows).toEqual([{ id: 1, notes: { marker: 'CELL_TRUNCATED', prefix: 'x'.repeat(4096) } }]);

    await admin(`UPDATE analytics.customers SET notes = repeat('y', 20000)`);
    const many = await rows('SELECT id, notes FROM customers ORDER BY id');
    expect(many).toMatchObject({ rowCount: 3, truncated: true });
    expect(many.bytesReturned).toBeLessThanOrEqual(65_536);
    expect(many.bytesReturned).toBe(Buffer.byteLength(JSON.stringify(many.rows)));
  });

  it('refuses through the tool with SQL_GUARD_REJECTED and nothing else', async () => {
    for (const sql of [
      'SELECT * FROM pg_class',
      'WITH pg_authid AS (SELECT * FROM pg_authid) SELECT * FROM pg_authid',
      "SELECT 'x'::regclass",
      'SELECT * FROM orders FOR UPDATE',
      'DROP TABLE analytics.orders',
      'SELECT 1; SELECT 2',
      'SELECT syntax error from',
    ]) {
      expect(await query(sql), sql).toMatchObject({ isError: true, text: '{"code":"SQL_GUARD_REJECTED"}' });
    }
    expect(await query('SELECT $1')).toMatchObject({ text: '{"code":"SQL_GUARD_REJECTED"}' });
    expect((await admin('SELECT count(*) FROM analytics.orders')).rows).toHaveLength(1);
  });

  it('keeps engine messages, which can quote row values, away from the caller', async () => {
    const outcome = await query('SELECT name::int4 FROM customers');
    expect(outcome).toMatchObject({ isError: true, text: '{"code":"QUERY_FAILED"}' });
    expect(logged).toContainEqual(expect.objectContaining({ msg: 'query failed', data: { code: '22P02' } }));
    expect(JSON.stringify(logged)).not.toContain('Harbor');
  });

  it('refuses repeated column names instead of dropping a value', async () => {
    expect(await query('SELECT c.id, o.id FROM customers c JOIN orders o ON o.customer_id = c.id')).toMatchObject({
      text: '{"code":"DUPLICATE_COLUMN_NAME"}',
    });
  });

  it('is cut off by statement_timeout when an allowed query runs too long', { timeout: 40_000 }, async () => {
    // 12,000 orders and 12,000 tickets of one customer: 144 million joined rows.
    await admin(
      `INSERT INTO analytics.orders (id, customer_id, status, amount_cents, ordered_at)
       SELECT g, 1, 'load', 1, now() FROM generate_series(10000, 22000) g;
       INSERT INTO analytics.support_metrics (id, customer_id, subject, response_minutes, recorded_at)
       SELECT g, 1, 'load', 1, now() FROM generate_series(10000, 22000) g`,
    );
    const started = Date.now();
    expect(
      await query(`SELECT count(*) FROM customers c JOIN orders o ON o.customer_id = c.id
                     JOIN support_metrics s ON s.customer_id = c.id`),
    ).toMatchObject({ text: '{"code":"QUERY_FAILED"}' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
    expect(logged).toContainEqual(expect.objectContaining({ data: { code: '57014' } }));
  });

  it('cuts off a result that is too large to buffer, and keeps working', async () => {
    // 20 copies of a 1 MB cell in each of 3 rows: about 60 MB.
    await admin(`UPDATE analytics.customers SET notes = repeat('z', 1000000)`);
    const columns = Array.from({ length: 20 }, (_, i) => `notes AS c${i}`).join(', ');
    const before = process.memoryUsage().rss;
    expect(await query(`SELECT ${columns} FROM customers`)).toMatchObject({
      isError: true,
      text: '{"code":"RESULT_TOO_LARGE"}',
    });
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
    expect(logged).toContainEqual(expect.objectContaining({ data: { code: 'RESULT_TOO_LARGE' } }));
    expect((await rows('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
  });

  it('refuses extra keys, out-of-range values and a client-supplied identity', async () => {
    for (const args of [
      { sql: 'SELECT 1', tenantId: 'other' },
      { sql: 'SELECT 1', maxRows: 101 },
      { sql: 'x'.repeat(2001) },
      { sql: 'SELECT 1', params: Array(21).fill(1) },
    ]) {
      const outcome = await call(client, 'db_query_readonly', args);
      expect(outcome.isError).toBe(true);
      expect(outcome.text).toContain('Input validation error');
    }
  });
});

describe('below the guard', () => {
  it('read_only_tx_and_timeouts_enforced', { timeout: 20_000 }, async () => {
    const settings = await pools.analytics.readOnly((q) =>
      q(`SELECT current_user AS role, current_setting('transaction_read_only') AS ro,
                current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock,
                current_setting('search_path') AS path, current_setting('work_mem') AS mem,
                current_setting('max_parallel_workers_per_gather') AS workers,
                current_setting('temp_file_limit') AS temp, current_setting('enable_hashjoin') AS hashjoin`),
    );
    expect(settings.rows).toEqual([
      { role: 'gatekeeper_ro', ro: 'on', statement: '3s', lock: '1s', path: 'analytics', mem: '4MB', workers: '0', temp: '16MB', hashjoin: 'off' },
    ]);
    const run = (sql: string) => sqlstate(pools.analytics.readOnly((q) => q(sql)));
    expect(await run('DELETE FROM analytics.orders')).toBe('25006');
    expect(await run('SELECT pg_sleep(10)')).toBe('42501');
    expect(await run('SELECT * FROM pg_authid')).toBe('42501');
  });
});

// Both places set it, so each is checked without the other.
describe('enable_hashjoin', () => {
  const SHOW = "SELECT current_setting('enable_hashjoin') AS v";

  it('is off in a session of gatekeeper_ro from its start, without the gateway', async () => {
    const connectionString = gatewayEnv()['ANALYTICS_DATABASE_URL']!;
    expect((await withClient({ connectionString }, (c) => c.query(SHOW))).rows).toEqual([{ v: 'off' }]);
  });

  it('is set off again in every read-only transaction, whatever the role default says', async () => {
    await admin('ALTER ROLE gatekeeper_ro SET enable_hashjoin = on');
    const own = createPools(loadConfig(gatewayEnv()), logger);
    try {
      expect((await own.analytics.readOnly((q) => q(SHOW))).rows).toEqual([{ v: 'off' }]);
    } finally {
      await own.end();
      await admin('ALTER ROLE gatekeeper_ro SET enable_hashjoin = off');
    }
  });
});

describe('temp_file_limit', () => {
  const run = (sql: string) => sqlstate(pools.analytics.readOnly((q) => q(sql)));

  it('stops a session that spills too much to disk, and cannot be raised by it', { timeout: 20_000 }, async () => {
    const shown = await pools.analytics.readOnly((q) => q("SELECT current_setting('temp_file_limit') AS v"));
    expect(shown.rows).toEqual([{ v: '16MB' }]);
    // About 200 MB to sort.
    expect(await run("SELECT repeat('x', 1000) || g FROM generate_series(1, 200000) g ORDER BY 1")).toBe('53400');
    expect(await run('SET temp_file_limit = -1')).toBe('42501');
    expect(await run("SELECT set_config('temp_file_limit', '-1', true)")).toBe('42501');
  });
});

describe('db_list_schema', () => {
  it('returns the column metadata of the four allowlisted tables only', async () => {
    await admin('CREATE TABLE analytics.hidden (x int); GRANT SELECT ON analytics.hidden TO gatekeeper_ro');
    const { body, isError } = await call(client, 'db_list_schema');
    expect(isError).toBe(false);
    const tables = body['tables'] as { name: string; columns: { name: string }[] }[];
    expect(tables.map((t) => t.name)).toEqual(['customers', 'orders', 'support_metrics', 'daily_revenue']);
    expect(tables[0]!.columns).toEqual([
      { name: 'id', type: 'integer', nullable: false },
      { name: 'name', type: 'text', nullable: false },
      { name: 'region', type: 'text', nullable: false },
      { name: 'notes', type: 'text', nullable: true },
      { name: 'signed_up', type: 'date', nullable: false },
    ]);
    expect(JSON.stringify(body)).not.toContain('hidden');
    await admin('DROP TABLE analytics.hidden');
  });

  it('lists exactly the columns the guard counts, with the kinds it assumes', async () => {
    const { body } = await call(client, 'db_list_schema');
    const tables = body['tables'] as { name: string; columns: { name: string; type: string }[] }[];
    // The guard expands `*` from its own list, so a migration must not outgrow it.
    expect(tables.map((t) => [t.name, t.columns.map((c) => c.name)])).toEqual([...TABLE_COLUMNS]);
    // A numeric or unbounded type treated as `int` would reopen wide arithmetic.
    const kinds: Record<string, string> = {
      integer: 'int', bigint: 'int', text: 'text', date: 'time', 'timestamp with time zone': 'time',
    };
    expect(tables.map((t) => [t.name, t.columns.map((c) => [c.name, kinds[c.type]])])).toEqual(
      [...TABLE_KINDS].map(([name, columns]) => [name, [...columns]]),
    );
  });

  it('every listed column can be referenced with a qualifier', async () => {
    const { body } = await call(client, 'db_list_schema');
    for (const table of body['tables'] as { name: string; columns: { name: string }[] }[]) {
      const list = table.columns.map(({ name }) => `t.${name}`).join(', ');
      // The guard holds its own list of column names, which a migration could outgrow.
      expect((await query(`SELECT ${list} FROM analytics.${table.name} t`)).isError, table.name).toBe(false);
    }
  });
});

describe('scopes', () => {
  it('refuses both tools without read:db, before any analytics work', async () => {
    const other = await clientFor('read:task', 'write:task', 'read:audit');
    expect(await call(other, 'db_list_schema')).toMatchObject({ isError: true, text: '{"code":"FORBIDDEN"}' });
    expect(await call(other, 'db_query_readonly', { sql: 'SELECT * FROM orders' })).toMatchObject({
      isError: true,
      text: '{"code":"FORBIDDEN"}',
    });
  });

  it.each([['read:db' as const], ['read:task' as const]])('serves the manifest with %s', async (scope) => {
    const reader = await clientFor(scope);
    const result = await reader.readResource({ uri: 'gatekeeper://manifest' });
    const { manifest, sha256 } = JSON.parse((result.contents[0] as { text: string }).text) as {
      manifest: unknown;
      sha256: string;
    };
    expect(manifest).toEqual(buildManifest());
    expect(sha256).toBe(createHash('sha256').update(canonicalJson(manifest)).digest('hex'));
  });

  it('refuses the manifest without read:db or read:task', async () => {
    const other = await clientFor('write:task', 'read:audit');
    await expect(other.readResource({ uri: 'gatekeeper://manifest' })).rejects.toThrow('FORBIDDEN');
  });

  it('offers exactly the tools and resources of the manifest', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))).toEqual(
      buildManifest().tools,
    );
    const { resources } = await client.listResources();
    expect(resources.map(({ name, uri, description, mimeType }) => ({ name, uri, description, mimeType }))).toEqual(
      buildManifest().resources,
    );
  });
});
