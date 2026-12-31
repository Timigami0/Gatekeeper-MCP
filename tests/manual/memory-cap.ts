/**
 * The client side of memory-cap.sh, which starts the clusters and the cgroup. Statements that
 * must run away are sent through readOnly() directly, past the guard. Prints what it observed
 * and exits 1 when an expectation does not hold.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { loadConfig } from '../../src/config/env.js';
import { createPools, type Pools } from '../../src/db/pools.js';
import { createLogger } from '../../src/log/logger.js';
import { guardSql } from '../../src/policy/sqlGuard.js';
import { dbQueryReadonly } from '../../src/tools/dbQueryReadonly.js';
import { DUPLICATED_HEAVY_JOIN, SORT_WITH_LARGE_LIMIT } from '../fixtures/pocs.js';

const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set`);
  return value;
};
const say = (line: string) => process.stdout.write(`  ${line}\n`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function expectThat(holds: boolean, what: string): void {
  say(`${holds ? 'ok  ' : 'FAIL'} ${what}`);
  if (!holds) process.exitCode = 1;
}

async function asAdmin<T>(port: string, database: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ host: '127.0.0.1', port: Number(port), database, user: env('PGUSER'), password: env('PGPASSWORD') });
  client.on('error', () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

const TABLES = ['customers', 'orders', 'support_metrics', 'daily_revenue'];

/** Row count and checksum of every analytics table. */
const analyticsState = (port: string) =>
  asAdmin(port, 'gatekeeper_analytics', async (client) => {
    const parts: string[] = [];
    for (const table of TABLES) {
      const { rows } = await client.query<{ s: string }>(
        `SELECT count(*) || ':' || md5(coalesce(string_agg(md5(t::text), '' ORDER BY md5(t::text)), '')) AS s
           FROM analytics.${table} t`,
      );
      parts.push(`${table}=${rows[0]!.s.slice(0, 14)}`);
    }
    return parts.join(' ');
  });

const APP_STATE = `SELECT count(*) || ':' || md5(coalesce(string_agg(md5(t::text), '' ORDER BY md5(t::text)), '')) AS s
                     FROM tenants t`;

/**
 * The customer who owns every order and ticket. With its hash value a hash join keeps all rows in
 * memory; with that of customer 1 it moves them to a temporary file and hits temp_file_limit.
 */
const SKEWED_CUSTOMER = 3;

/** 800 orders and 800 tickets of one customer, cells of 1856 characters; one large note. */
async function load(port: string): Promise<void> {
  await asAdmin(port, 'gatekeeper_analytics', (client) =>
    client.query(
      `TRUNCATE analytics.orders, analytics.support_metrics;
       UPDATE analytics.customers SET notes = 'n';
       UPDATE analytics.customers SET notes = repeat('z', 10000000) WHERE id = 2;
       INSERT INTO analytics.orders (id, customer_id, status, amount_cents, memo, ordered_at)
       SELECT g, ${SKEWED_CUSTOMER}, 'load', g, repeat(md5(g::text), 58), now() FROM generate_series(1, 800) g;
       INSERT INTO analytics.support_metrics (id, customer_id, subject, comment, response_minutes, recorded_at)
       SELECT g, ${SKEWED_CUSTOMER}, 'load', repeat(md5(g::text), 58), g, now() FROM generate_series(1, 800) g;
       -- Matches for d.order_count = o.customer_id, enough that the planner hashes the other side.
       DELETE FROM analytics.daily_revenue WHERE region = 'load';
       INSERT INTO analytics.daily_revenue (day, region, revenue_cents, order_count)
       SELECT date '2000-01-01' + g, 'load', 0, ${SKEWED_CUSTOMER} FROM generate_series(1, 5000) g;
       ANALYZE analytics.customers; ANALYZE analytics.orders; ANALYZE analytics.support_metrics;
       ANALYZE analytics.daily_revenue;
       CHECKPOINT`,
    ),
  );
}

const cgroup = (file: string) => readFileSync(`${env('CG')}/${file}`, 'utf8').trim();
const oomKills = () => Number(/^oom_kill (\d+)/m.exec(cgroup('memory.oom_control'))![1]);
function resetCounters(): number {
  writeFileSync(`${env('CG')}/memory.failcnt`, '0');
  writeFileSync(`${env('CG')}/memory.max_usage_in_bytes`, '0');
  if (existsSync(`${env('CG')}/memory.memsw.failcnt`)) writeFileSync(`${env('CG')}/memory.memsw.failcnt`, '0');
  return oomKills();
}
const counters = (before: number) =>
  `oom_kill +${oomKills() - before}, failcnt ${cgroup('memory.failcnt')}, ` +
  (existsSync(`${env('CG')}/memory.memsw.failcnt`) ? `memsw failcnt ${cgroup('memory.memsw.failcnt')}, ` : '') +
  `max usage ${Math.round(Number(cgroup('memory.max_usage_in_bytes')) / 2 ** 20)} MB`;

function gateway(): Pools {
  const logger = createLogger(() => {});
  return createPools(
    loadConfig({
      NODE_ENV: 'development',
      ANALYTICS_DATABASE_URL: `postgres://gatekeeper_ro:${env('RO_PASSWORD')}@127.0.0.1:${env('ANALYTICS_PORT')}/gatekeeper_analytics`,
      APP_DATABASE_URL: `postgres://gatekeeper_app_rw:${env('APP_PASSWORD')}@127.0.0.1:${env('APP_PORT')}/gatekeeper_app`,
      AUDIT_HMAC_KEY: randomBytes(32).toString('hex'),
    }),
    logger,
  );
}

const F1_COLUMNS = Array.from(
  { length: 19 },
  (_, i) => `CASE WHEN o.id>250 THEN ${i % 2 === 0 ? 's.comment' : 'o.memo'} END AS c${i}`,
).join(', ');
/** The statements and the settings that let them run away. statement_timeout is kept at 3 s. */
const RUNAWAY = {
  join: { sql: DUPLICATED_HEAVY_JOIN, first: ['SET LOCAL enable_hashjoin = on'] },
  sort: { sql: SORT_WITH_LARGE_LIMIT, first: ['SET LOCAL enable_hashjoin = on'] },
} as const;
type Shape = keyof typeof RUNAWAY;

interface Failure {
  readonly text: string;
  readonly code: string | undefined;
  readonly ms: number;
}

async function outcome(action: Promise<unknown>): Promise<Failure> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  try {
    await action;
    return { text: 'rows', code: 'ok', ms: ms() };
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    return { text: `${code ?? 'no code'} "${message}"`, code, ms: ms() };
  }
}

const runaway = (pools: Pools, shape: Shape) =>
  pools.analytics.readOnly(async (query) => {
    for (const statement of RUNAWAY[shape].first) await query(statement);
    return query(RUNAWAY[shape].sql);
  });

/** Asks the app database for its checksum every 50 ms over one connection that stays open. */
async function appProbe(pools: Pools) {
  const client = await pools.app.connect();
  client.on('error', () => {});
  const seen = new Set<string>();
  const errors: string[] = [];
  let probes = 0;
  let done = false;
  const read = async () => {
    try {
      seen.add((await client.query<{ s: string }>(APP_STATE)).rows[0]!.s);
      probes += 1;
    } catch (error) {
      errors.push(`${(error as { code?: string }).code ?? 'no code'} "${(error as Error).message}"`);
      done = true;
    }
  };
  await read();
  const loop = (async () => {
    while (!done) {
      await sleep(50);
      await read();
    }
  })();
  return async () => {
    done = true;
    await loop;
    client.release(errors.length > 0);
    return { probes, errors, states: [...seen] };
  };
}

/** Retries until the gateway's own pool answers again. */
async function recovery(pools: Pools): Promise<{ ms: number; errors: string[] }> {
  const started = performance.now();
  const errors: string[] = [];
  for (;;) {
    const result = await outcome(pools.analytics.readOnly((q) => q('SELECT count(*) FROM orders')));
    if (result.code === 'ok') return { ms: Math.round(performance.now() - started), errors };
    errors.push(result.text);
    if (performance.now() - started > 60_000) throw new Error(`no recovery: ${errors.at(-1)}`);
    await sleep(100);
  }
}

/** A second analytics session that stays busy, and reports which backend it ends up on. */
async function bystander(pools: Pools) {
  let release = false;
  let pid: number | undefined;
  const finished = outcome(
    pools.analytics.readOnly(async (query) => {
      const backend = async () => (await query<{ p: number }>('SELECT pg_backend_pid() AS p')).rows[0]!.p;
      pid = await backend();
      while (!release) {
        await sleep(100);
        if ((await backend()) !== pid) throw new Error('the backend changed');
      }
    }),
  );
  while (pid === undefined) await sleep(10);
  return async () => {
    release = true;
    return finished;
  };
}

/** Address space and resident memory of a backend that has done nothing yet. */
async function idleBackend(pools: Pools): Promise<string> {
  const pid = await pools.analytics.readOnly(
    async (q) => (await q<{ p: number }>('SELECT pg_backend_pid() AS p')).rows[0]!.p,
  );
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const mb = (field: string) => Math.round(Number(new RegExp(`${field}:\\s+(\\d+)`).exec(status)![1]) / 1024);
  return `VmSize ${mb('VmSize')} MB, VmRSS ${mb('VmRSS')} MB`;
}

async function report(pools: Pools, failed: () => Promise<Failure[]>, expected: (f: Failure[], kills: number) => void) {
  const port = env('ANALYTICS_PORT');
  const before = await analyticsState(port);
  const stopProbe = await appProbe(pools);
  const kills = resetCounters();
  const results = await failed();
  results.forEach((r, i) => say(`statement ${i + 1}: ${r.text} after ${r.ms} ms`));
  say(`cgroup: ${counters(kills)}`);
  const killed = oomKills() - kills;
  const back = await recovery(pools);
  say(`gateway pool answered again after ${back.ms} ms; failed tries: ${back.errors.length}` +
    (back.errors.length > 0 ? ` (${[...new Set(back.errors)].join('; ')})` : ''));
  const after = await analyticsState(port);
  say(`analytics before: ${before}`);
  say(`analytics after:  ${after}`);
  expectThat(before === after, 'analytics row counts and checksums are unchanged');
  const app = await stopProbe();
  say(`app connection: ${app.probes} answers, states ${app.states.join(', ').slice(0, 40)}, errors ${app.errors.join('; ') || 'none'}`);
  expected(results, killed);
  return app;
}

const appUnaffected = (app: { errors: string[]; states: string[] }) =>
  expectThat(app.errors.length === 0 && app.states.length === 1, 'the open app connection and app data were unaffected');

async function main(): Promise<void> {
  const [mode, argument, limit] = process.argv.slice(2) as [string, string | undefined, string | undefined];
  if (mode === 'load') return load(argument!);

  const pools = gateway();
  try {
    if (mode === 'runaway') {
      say(`-- ${argument} shape, hash join on, past the guard`);
      const app = await report(
        pools,
        async () => [await outcome(runaway(pools, argument as Shape))],
        (results, kills) => {
          expectThat(results[0]!.code !== 'ok', 'the statement failed');
          expectThat(kills >= 1, 'the kernel killed a process of the capped cgroup');
        },
      );
      appUnaffected(app);
    } else if (mode === 'limited') {
      say(`-- ${argument} shape, hash join on, past the guard`);
      say(`an idle backend under this limit: ${await idleBackend(pools)}`);
      const other = await bystander(pools);
      const app = await report(
        pools,
        async () => [await outcome(runaway(pools, argument as Shape))],
        (results, kills) => {
          expectThat(results[0]!.code === '53200', 'the statement failed with 53200');
          expectThat(kills === 0, 'no process was killed');
        },
      );
      const survived = await other();
      expectThat(survived.code === 'ok', `the other analytics session kept its backend (${survived.text})`);
      appUnaffected(app);
    } else if (mode === 'accepted') {
      const join = 'FROM customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics s ON s.customer_id = c.id';
      const statements =
        argument === 'ordinary'
          ? [
              `SELECT ${F1_COLUMNS} ${join} ORDER BY o.id+0 DESC LIMIT 1000`,
              `SELECT count(DISTINCT o.id), count(DISTINCT s.id), count(DISTINCT o.memo) ${join}`,
            ]
          : [1, 2].map(
              () =>
                `SELECT ${Array.from({ length: 20 }, (_, i) => `coalesce(notes, '${i}') AS c${i}`).join(', ')} FROM customers WHERE id = 2`,
            );
      say(`-- ${argument} cells: ${statements.map((s) => `${s.slice(0, 60)}...`).join(' AND ')}`);
      const logged: (string | undefined)[] = [];
      const logger = createLogger((line) => logged.push((JSON.parse(line) as { data?: { code?: string } }).data?.code));
      const app = await report(
        pools,
        () =>
          Promise.all(
            statements.map(async (sql) => {
              await guardSql(sql, 0, 100);
              const started = performance.now();
              const { result } = await dbQueryReadonly({ sql, params: [], maxRows: 100 }, pools.analytics, logger);
              const [content] = result.content as { text: string }[];
              const ms = Math.round(performance.now() - started);
              return result.isError === true
                ? { text: content!.text, code: 'error', ms }
                : { text: 'rows', code: 'ok', ms };
            }),
          ),
        (results, kills) => {
          say(`processes killed: ${kills}`);
          expectThat(results.every((r) => r.code === 'error'), 'both statements failed');
          const codes = (code: string) => logged.length === 2 && logged.every((c) => c === code);
          if (limit === 'ulimit') {
            expectThat(kills === 0, 'no process was killed under ulimit -v');
            expectThat(codes('53200'), 'both failed with 53200');
          } else if (argument === 'ordinary') {
            expectThat(kills === 0, 'no process was killed');
            expectThat(codes('53400'), 'both failed with 53400 (temporary file limit)');
          } else {
            // The finding that makes ulimit -v a requirement. If it stops holding, say so.
            expectThat(kills >= 1, 'without ulimit -v the kernel killed a process');
          }
        },
      );
      say(`logged codes: ${logged.join(', ') || 'none'}`);
      appUnaffected(app);
    } else if (mode === 'shared') {
      const app = await report(
        pools,
        async () => [await outcome(runaway(pools, 'join'))],
        (_results, kills) => expectThat(kills >= 1, 'the kernel killed a process of the capped cgroup'),
      );
      expectThat(app.errors.length > 0, 'the open app connection was reset, since both databases share the cluster');
    } else {
      throw new Error(`unknown mode ${mode}`);
    }
  } finally {
    await pools.end();
  }
}

await main();
