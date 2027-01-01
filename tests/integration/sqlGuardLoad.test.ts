/**
 * The heaviest statements the guard still accepts, and a sample of the fuzzer's, run through
 * the query tool on the real server. Each must finish or be cancelled near statement_timeout.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createPools, type Pools } from '../../src/db/pools.js';
import { createLogger } from '../../src/log/logger.js';
import { guardSql } from '../../src/policy/sqlGuard.js';
import { dbQueryReadonly } from '../../src/tools/dbQueryReadonly.js';
import { DUPLICATED_HEAVY_JOIN, SORT_WITH_LARGE_LIMIT } from '../fixtures/pocs.js';
import { generator } from '../fixtures/sqlFuzz.js';
import { gatewayEnv, prepareDatabase } from './gateway.js';
import { connection, resetCluster, sqlstate, withClient } from './helpers.js';

/** statement_timeout is 3 s; the rest is the transaction around the statement. */
const LIMIT_MS = 3500;
const FUZZ_QUERIES = 150;
const ROWS = 4000;

let pools: Pools;
let logged: { data?: { code?: string } }[] = [];
const logger = createLogger((line) => logged.push(JSON.parse(line)));

beforeAll(async () => {
  await prepareDatabase();
  // One customer owns every row, so the three-table join has ROWS * ROWS rows.
  await withClient(connection('gatekeeper_analytics'), (admin) =>
    admin.query(
      `INSERT INTO analytics.orders (id, customer_id, status, amount_cents, memo, ordered_at)
       SELECT g, 1, 'load', g, repeat(md5(g::text), 60), now() - g * interval '1 minute'
         FROM generate_series(10000, ${10000 + ROWS}) g;
       INSERT INTO analytics.support_metrics (id, customer_id, subject, comment, response_minutes, recorded_at)
       SELECT g, 1, 'load', repeat(md5(g::text), 60), g, now() FROM generate_series(10000, ${10000 + ROWS}) g;
       UPDATE analytics.customers SET notes = repeat('a', 1000000) WHERE id = 1`,
    ),
  );
  pools = createPools(loadConfig(gatewayEnv()), logger);
});

afterAll(async () => {
  await pools?.end();
  await resetCluster();
});

/** Peak resident memory of a backend in MB, or 0 when it has already gone. */
function peakMb(pid: number): number {
  try {
    return Math.round(Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1]) / 1024);
  } catch {
    return 0;
  }
}

async function timed(sql: string, params: (string | number)[] = []) {
  const pid = (await pools.analytics.readOnly((q) => q<{ pid: number }>('SELECT pg_backend_pid() AS pid'))).rows[0]!.pid;
  logged = [];
  const started = performance.now();
  const { result } = await dbQueryReadonly({ sql, params, maxRows: 100 }, pools.analytics, logger);
  const ms = Math.round(performance.now() - started);
  const [content] = result.content as { text: string }[];
  const outcome = result.isError === true ? `${content!.text} ${logged[0]?.data?.code ?? ''}`.trim() : 'rows';
  return { sql, ms, outcome, peak: peakMb(pid) };
}

const JOIN = `customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics s ON s.customer_id = c.id`;
const many = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i)).join(', ');

const HEAVY: readonly string[] = [
  `SELECT count(*) FROM ${JOIN}`,
  `SELECT count(DISTINCT o.id), count(DISTINCT s.id), count(DISTINCT o.memo) FROM ${JOIN}`,
  `SELECT DISTINCT o.memo, s.comment FROM ${JOIN} ORDER BY 1, 2`,
  `SELECT o.memo, s.comment, c.notes FROM ${JOIN} ORDER BY o.memo DESC, s.comment`,
  `SELECT o.id, s.id, count(*) FROM ${JOIN} GROUP BY o.id, s.id ORDER BY 3 DESC`,
  `SELECT max(length(o.memo)), min(length(s.comment)), sum(o.amount_cents * s.response_minutes * o.id * s.id) FROM ${JOIN}`,
  `SELECT sum(o.amount_cents / 0.00000000000000001 / 999999999999999999 / 999999999999999999 / 999999999999999999) FROM ${JOIN}`,
  `SELECT count(*) FROM ${JOIN} WHERE lower(c.notes) LIKE '%${'a'.repeat(30)}b' OR upper(c.notes) ILIKE '%${'a'.repeat(30)}b'`,
  `SELECT ${many(8, (i) => `upper(c.notes) AS c${i}`)} FROM ${JOIN}`,
  `SELECT ${many(20, (i) => `c.notes AS c${i}`)} FROM ${JOIN} ORDER BY o.id`,
  `SELECT count(*) FROM ${JOIN} WHERE ${Array.from({ length: 8 }, () => 'lower(c.notes) = o.memo').join(' OR ')}`,
  // As many DISTINCT aggregates as allowed, each with a sort of its own.
  `SELECT ${many(10, (i) => `count(DISTINCT coalesce(o.memo, '${i}')) AS c${i}`)} FROM ${JOIN}`,
  // Every join row matches the next condition only after all 50 items were tried.
  `SELECT count(*) FROM ${JOIN} WHERE o.memo IN (${many(50, (i) => `'${i}'`)}) OR s.id > 0`,
];

describe('accepted statements stay within statement_timeout', () => {
  it('the heaviest shapes', { timeout: 120_000 }, async () => {
    const results: Awaited<ReturnType<typeof timed>>[] = [];
    for (const sql of HEAVY) {
      await expect(guardSql(sql, 0, 100), sql).resolves.toContain('gk_guarded');
      results.push(await timed(sql));
    }
    console.info(results.map((r) => `${r.ms} ms, ${r.peak} MB, ${r.outcome}: ${r.sql.slice(0, 110)}`).join('\n'));
    for (const r of results) expect(r.ms, r.sql).toBeLessThan(LIMIT_MS);
    for (const r of results) expect(r.peak, r.sql).toBeLessThan(400);
  });

  it('a sample of accepted fuzz queries', { timeout: 600_000 }, async () => {
    const next = generator(4);
    const results: Awaited<ReturnType<typeof timed>>[] = [];
    while (results.length < FUZZ_QUERIES) {
      const { sql, params } = next();
      try {
        await guardSql(sql, params, 100);
      } catch {
        continue;
      }
      results.push(await timed(sql, Array<string>(params).fill('1')));
    }
    const count = (outcome: (o: string) => boolean) => results.filter((r) => outcome(r.outcome)).length;
    const slowest = results.reduce((a, b) => (b.ms > a.ms ? b : a));
    console.info(
      `${results.length} fuzz queries: ${count((o) => o === 'rows')} returned rows, ${count((o) => o.endsWith('57014'))} timed out, ` +
        `slowest ${slowest.ms} ms, peak ${Math.max(...results.map((r) => r.peak))} MB`,
    );
    for (const r of results) expect(r.ms, r.sql).toBeLessThan(LIMIT_MS);
    // Not vacuous: most are valid SQL for the server, not only for the guard.
    expect(count((o) => o === 'rows')).toBeGreaterThan(FUZZ_QUERIES / 3);
  });
});

/** statement_timeout can end a query long before the memory it would take; well above what is used. */
const PEAK_LIMIT_MB = 200;
/** Enough rows for one customer to reach hundreds of MB when memory follows groups times cell size. */
const SKEWED = 500;

/** Runs one statement on a backend of its own, sampling its peak while it runs. */
async function measured(sql: string) {
  const own = createPools(loadConfig(gatewayEnv()), logger);
  try {
    const pid = (await own.analytics.readOnly((q) => q<{ pid: number }>('SELECT pg_backend_pid() AS pid'))).rows[0]!.pid;
    let peak = peakMb(pid);
    // The session is destroyed after an oversized result, so one reading at the end is not enough.
    const sampler = setInterval(() => (peak = Math.max(peak, peakMb(pid))), 5);
    logged = [];
    const { result } = await dbQueryReadonly({ sql, params: [], maxRows: 100 }, own.analytics, logger);
    clearInterval(sampler);
    const [content] = result.content as { text: string }[];
    const outcome = result.isError === true ? `${content!.text} ${logged[0]?.data?.code ?? ''}`.trim() : 'rows';
    return { sql, peak: Math.max(peak, peakMb(pid)), outcome };
  } finally {
    await own.end();
  }
}

async function measure(statements: readonly string[]) {
  const results: Awaited<ReturnType<typeof measured>>[] = [];
  for (const sql of statements) results.push(await measured(sql));
  console.info(results.map((r) => `${r.peak} MB, ${r.outcome}: ${r.sql.slice(0, 110)}`).join('\n'));
  for (const r of results) {
    expect(r.peak, r.sql).toBeGreaterThan(0);
    expect(r.peak, r.sql).toBeLessThan(PEAK_LIMIT_MB);
  }
}

// One large cell, one customer who owns almost every row, and grouping over the join of them.
describe('backend memory with a skewed key and a large cell', () => {
  const load = (sql: string) => withClient(connection('gatekeeper_analytics'), (admin) => admin.query(sql));

  beforeAll(async () => {
    // Rows of another customer come first: a sort fills with them before it meets the large cell.
    await load(
      `TRUNCATE analytics.orders, analytics.support_metrics;
       INSERT INTO analytics.orders (id, customer_id, status, amount_cents, memo, ordered_at)
       SELECT g, 2, 'load', g, 'm', now() FROM generate_series(1, 400) g;
       INSERT INTO analytics.orders (id, customer_id, status, amount_cents, memo, ordered_at)
       SELECT g, 1, 'load', g, repeat(md5(g::text), 60), now() FROM generate_series(10000, ${10000 + SKEWED - 1}) g;
       INSERT INTO analytics.support_metrics (id, customer_id, subject, response_minutes, recorded_at)
       VALUES (1, 2, 'load', 1, now());
       INSERT INTO analytics.support_metrics (id, customer_id, subject, comment, response_minutes, recorded_at)
       SELECT g, 1, 'load', repeat(md5(g::text), 60), g, now() FROM generate_series(10000, ${10000 + SKEWED - 1}) g;
       ANALYZE analytics.customers; ANALYZE analytics.orders; ANALYZE analytics.support_metrics`,
    );
  });

  it('grouped, sorted and aggregated statements, the refused shapes among them', { timeout: 120_000 }, async () => {
    const terms = Array.from({ length: 10 }, (_, i) => `max(coalesce(c.notes,'${i}'))>'b'`).join(' AND ');
    const copies = many(8, (i) => `${i % 2 ? 'upper' : 'lower'}(c.notes) AS c${i}`);
    await measure([
      // Refused. The first three reached hundreds of MB or ran out of memory when accepted; the
      // fourth ended on the temporary file limit and is refused as a precaution.
      `SELECT s.id FROM ${JOIN} GROUP BY s.id HAVING max(c.notes)>'b'`,
      `SELECT s.id FROM ${JOIN} GROUP BY s.id HAVING ${terms}`,
      `SELECT ${copies} FROM ${JOIN} ORDER BY c.id + 0, o.id + s.id`,
      `SELECT o.id FROM ${JOIN} GROUP BY ${many(8, () => 'lower(c.notes)')}, o.id, c.id ORDER BY c.id + 0, o.id + 1`,
      // Accepted.
      `SELECT s.id, count(DISTINCT c.notes) FROM ${JOIN} GROUP BY s.id`,
      `SELECT c.notes, s.id, count(*) FROM ${JOIN} GROUP BY c.notes, s.id`,
      `SELECT lower(c.notes) AS n, s.id, count(*) FROM ${JOIN} GROUP BY n, s.id`,
      `SELECT ${copies} FROM ${JOIN}`,
      `SELECT ${many(19, (i) => `c.notes AS c${i}`)} FROM ${JOIN} ORDER BY c.id + 0, o.id + s.id`,
    ]);
  });

  it('casts from a large text value', { timeout: 60_000 }, async () => {
    await load(`UPDATE analytics.customers SET notes = repeat(' ', 10000000) || '1' WHERE id = 1`);
    const casts = (n: number) =>
      `SELECT id FROM customers WHERE id = 1 AND ${Array.from({ length: n }, () => 'notes::int<=notes::int').join(' AND ')}`;
    // 59 pairs reached 1154 MB; 4 pairs are as many casts as are accepted.
    await measure([casts(59), casts(4)]);
  });
});

/** The size the last review ran out of memory with: 800 orders and 800 tickets of one customer. */
const REVIEWED = 800;
/** With this key a hash join keeps every row in memory instead of hitting temp_file_limit. */
const CUSTOMER = 3;

describe('the two queries of the last review, on their data', () => {
  beforeAll(async () => {
    await withClient(connection('gatekeeper_analytics'), (admin) =>
      admin.query(
        `TRUNCATE analytics.orders, analytics.support_metrics;
         UPDATE analytics.customers SET notes = 'n';
         INSERT INTO analytics.orders (id, customer_id, status, amount_cents, memo, ordered_at)
         SELECT g, ${CUSTOMER}, 'load', g, repeat(md5(g::text), 58), now() FROM generate_series(1, ${REVIEWED}) g;
         INSERT INTO analytics.support_metrics (id, customer_id, subject, comment, response_minutes, recorded_at)
         SELECT g, ${CUSTOMER}, 'load', repeat(md5(g::text), 58), g, now() FROM generate_series(1, ${REVIEWED}) g;
         -- Matches for d.order_count = o.customer_id and for d.region = c.region.
         INSERT INTO analytics.daily_revenue (day, region, revenue_cents, order_count)
         SELECT date '2000-01-01' + g, 'emea', 0, ${CUSTOMER} FROM generate_series(1, 5000) g;
         ANALYZE analytics.customers; ANALYZE analytics.orders; ANALYZE analytics.support_metrics;
         ANALYZE analytics.daily_revenue`,
      ),
    );
  });

  it('are refused by the guard before the server sees them', async () => {
    for (const sql of [SORT_WITH_LARGE_LIMIT, DUPLICATED_HEAVY_JOIN]) {
      logged = [];
      const { result } = await dbQueryReadonly({ sql, params: [], maxRows: 100 }, pools.analytics, logger);
      expect(result).toMatchObject({ isError: true, content: [{ text: '{"code":"SQL_GUARD_REJECTED"}' }] });
      expect(logged).toEqual([]);
    }
  });

  it('are not planned as a hash join, even past the guard', async () => {
    const plan = (prepare: string[]) =>
      pools.analytics.readOnly(async (q) => {
        for (const statement of prepare) await q(statement);
        const result = await q<{ 'QUERY PLAN': string }>(`EXPLAIN (COSTS OFF) ${DUPLICATED_HEAVY_JOIN}`);
        return result.rows.map((row) => row['QUERY PLAN']).join('\n');
      });
    expect(await plan([])).not.toContain('Hash Join');
    // Positive control: with the setting on, the other two tables are joined and then hashed.
    expect(await plan(['SET LOCAL enable_hashjoin = on'])).toMatch(/Hash Join[^]*->  Hash\n +->  (Nested Loop|Merge Join)/);
  });

  it('stay small past the guard too, with the role settings', { timeout: 60_000 }, async () => {
    for (const sql of [DUPLICATED_HEAVY_JOIN, SORT_WITH_LARGE_LIMIT]) {
      const own = createPools(loadConfig(gatewayEnv()), logger);
      try {
        const pid = (await own.analytics.readOnly((q) => q<{ pid: number }>('SELECT pg_backend_pid() AS pid'))).rows[0]!.pid;
        let peak = 0;
        const sampler = setInterval(() => (peak = Math.max(peak, peakMb(pid))), 5);
        const code = await sqlstate(own.analytics.readOnly((q) => q(sql)));
        clearInterval(sampler);
        peak = Math.max(peak, peakMb(pid));
        console.info(`${peak} MB, ${code}, past the guard: ${sql.slice(0, 90)}`);
        expect(peak).toBeGreaterThan(0);
        expect(peak).toBeLessThan(PEAK_LIMIT_MB);
      } finally {
        await own.end();
      }
    }
  });

  it('stay small in the nearest forms the guard accepts', { timeout: 120_000 }, async () => {
    const two = 'FROM orders o JOIN support_metrics s ON s.customer_id = o.customer_id';
    const three = `${two} JOIN customers c ON c.id = s.customer_id`;
    const counted = 'SELECT count(o.memo) a, count(s.comment) c';
    const always = 'nullif(o.id,0)=o.id AND nullif(s.id,0)=s.id';
    await measure([
      SORT_WITH_LARGE_LIMIT.replace('LIMIT 25000', 'LIMIT 1000'),
      SORT_WITH_LARGE_LIMIT.replace(' LIMIT 25000', ''),
      // The always-true conditions of the second query, moved to WHERE where the guard allows them.
      `${counted} ${two} WHERE ${always}`,
      `SELECT count(o.memo) a FROM customers c JOIN orders o ON o.customer_id = c.id JOIN daily_revenue d ON d.region = c.region WHERE nullif(o.id,0)=o.id AND nullif(c.id,0)=c.id AND nullif(d.order_count,0)=d.order_count`,
      `${counted} ${three} WHERE ${always} AND nullif(c.id,0)=c.id`,
      `${counted} ${three} WHERE ${always} AND o.memo <> s.comment`,
      `${counted} ${two} WHERE nullif(o.id,0)=s.id`,
      `${counted} ${two} WHERE o.memo = s.comment AND ${always}`,
      `SELECT o.memo, s.comment ${three} WHERE ${always} ORDER BY o.id + 0 DESC LIMIT 1000`,
      `SELECT DISTINCT o.memo, s.comment ${two} WHERE ${always} LIMIT 25000`,
      `SELECT o.memo, s.comment, count(*) ${two} WHERE ${always} GROUP BY o.memo, s.comment LIMIT 25000`,
    ]);
  });
});
