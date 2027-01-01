/**
 * gatekeeper_analytics must use collation C or POSIX: db/roles.sql refuses anything else at
 * setup, and the gateway refuses to run a statement on it.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { ANALYTICS_COLLATION_UNSAFE } from '../../src/db/collationCheck.js';
import { createPools, type Pools } from '../../src/db/pools.js';
import { createLogger } from '../../src/log/logger.js';
import { TABLE_KINDS } from '../../src/policy/sqlGuard.js';
import { dbListSchema } from '../../src/tools/dbListSchema.js';
import { dbQueryReadonly } from '../../src/tools/dbQueryReadonly.js';
import { SLOW_TEXT_COMPARISON } from '../fixtures/pocs.js';
import { startCluster, type Cluster } from './cluster.js';
import { gatewayEnv, prepareDatabase } from './gateway.js';
import { connection, migrate, resetCluster, sqlstate, withClient } from './helpers.js';

/** statement_timeout is 3 s. A comparison under a linguistic collation takes about 25 s. */
const FAST_MS = 1500;

let logged: { msg: string; data?: { code?: string } }[] = [];
const logger = createLogger((line) => logged.push(JSON.parse(line)));

/** A server, and the settings a gateway needs on it. */
interface Server {
  admin(database: string): pg.ClientConfig;
  env(): Record<string, string>;
  /** Overrides that point scripts/migrate.sh at it. */
  readonly migrateEnv: Record<string, string>;
}

const shared: Server = { admin: (database) => connection(database), env: () => gatewayEnv(), migrateEnv: {} };

const onAnalytics = (server: Server, sql: string) =>
  withClient(server.admin('gatekeeper_analytics'), (c) => c.query(sql));

const up = (server: Server) => migrate(['up'], server.migrateEnv);

function mustRun(server: Server, command: 'bootstrap' | 'up'): void {
  const result = migrate([command], server.migrateEnv);
  if (result.status !== 0) throw new Error(`migrate.sh ${command} failed: ${result.stderr}`);
}

const refusedBySetup = (server: Server, reason: string) => {
  const result = up(server);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(`${ANALYTICS_COLLATION_UNSAFE}: ${reason}`);
};
const DATABASE_REFUSED = 'gatekeeper_analytics must use the libc provider';
const COLUMN_REFUSED = 'a column of an analytics table';

/**
 * Replaces gatekeeper_analytics, migrated and readable by gatekeeper_ro. The grants are made
 * here because db/roles.sql makes none on a database it refuses: this is the database of an
 * operator who did not go through it, which only the gateway's own check can stop.
 */
async function recreate(server: Server, options: string) {
  await withClient(server.admin('postgres'), async (c) => {
    await c.query('DROP DATABASE IF EXISTS gatekeeper_analytics WITH (FORCE)');
    await c.query(`CREATE DATABASE gatekeeper_analytics TEMPLATE template0 ${options}`);
  });
  const setup = up(server);
  await onAnalytics(
    server,
    `GRANT USAGE ON SCHEMA analytics TO gatekeeper_ro;
     GRANT SELECT ON ALL TABLES IN SCHEMA analytics TO gatekeeper_ro;
     INSERT INTO analytics.customers VALUES (1, 'a', 'emea', NULL, '2026-01-01')`,
  );
  return setup;
}

async function withPools<T>(server: Server, work: (pools: Pools) => Promise<T>): Promise<T> {
  const pools = createPools(loadConfig(server.env()), logger);
  try {
    return await work(pools);
  } finally {
    await pools.end();
  }
}

async function query(pools: Pools, sql: string, params: string[] = []) {
  logged = [];
  const started = performance.now();
  const { result } = await dbQueryReadonly({ sql, params, maxRows: 100 }, pools.analytics, logger);
  const [content] = result.content as { text: string }[];
  return { isError: result.isError === true, text: content!.text, ms: performance.now() - started };
}

/** No statement of a caller is sent, through either tool or the pool, and the log says why. */
async function refusedAtRuntime(pools: Pools): Promise<void> {
  let ran = false;
  const attempt = pools.analytics.readOnly(async () => {
    ran = true;
  });
  expect(await sqlstate(attempt)).toBe(ANALYTICS_COLLATION_UNSAFE);
  expect(ran).toBe(false);

  const outcome = await query(pools, SLOW_TEXT_COMPARISON.sql, SLOW_TEXT_COMPARISON.params);
  expect(outcome).toMatchObject({ isError: true, text: '{"code":"QUERY_FAILED"}' });
  expect(outcome.ms).toBeLessThan(FAST_MS);
  expect(logged).toEqual([expect.objectContaining({ data: { code: ANALYTICS_COLLATION_UNSAFE } })]);

  logged = [];
  expect((await dbListSchema(pools.analytics, logger)).result.isError).toBe(true);
  expect(logged).toEqual([expect.objectContaining({ data: { code: ANALYTICS_COLLATION_UNSAFE } })]);
}

const runs = async (pools: Pools) => expect((await query(pools, 'SELECT id FROM customers')).isError).toBe(false);

const setCollation = (server: Server, table: string, column: string, collation: string) =>
  onAnalytics(server, `ALTER TABLE analytics.${table} ALTER COLUMN ${column} TYPE text COLLATE ${collation}`);

const textColumns = [...TABLE_KINDS].flatMap(([table, columns]) =>
  [...columns].filter(([, kind]) => kind === 'text').map(([column]) => [table, column] as const),
);

beforeAll(async () => {
  await prepareDatabase();
});

afterAll(async () => {
  await resetCluster();
});

describe('a database with byte-order collation', () => {
  it.each([
    "LC_COLLATE 'C' LC_CTYPE 'C'",
    "LC_COLLATE 'POSIX' LC_CTYPE 'POSIX'",
    "LC_COLLATE 'C' LC_CTYPE 'C.UTF-8'",
  ])('passes setup and runtime: %s', async (options) => {
    expect((await recreate(shared, options)).status).toBe(0);
    await withPools(shared, runs);
  });
});

describe('a database without byte-order collation', () => {
  it.each([
    ['libc C.UTF-8', "LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8'"],
    // datcollate says C, and comparisons are ICU's.
    ['ICU en-US with datcollate C', "LOCALE_PROVIDER icu ICU_LOCALE 'en-US' LC_COLLATE 'C' LC_CTYPE 'C'"],
  ])('is refused by db/roles.sql and by the gateway: %s', async (_name, options) => {
    const setup = await recreate(shared, options);
    expect(setup.status).not.toBe(0);
    expect(setup.stderr).toContain(`${ANALYTICS_COLLATION_UNSAFE}: ${DATABASE_REFUSED}`);
    await withPools(shared, refusedAtRuntime);
  });
});

describe('a column of an analytics table', () => {
  beforeAll(async () => {
    expect((await recreate(shared, "LC_COLLATE 'C' LC_CTYPE 'C'")).status).toBe(0);
  });

  it.each(['"C"', '"POSIX"', '"default"', 'ucs_basic'])('may have collation %s', async (collation) => {
    await setCollation(shared, 'customers', 'name', collation);
    mustRun(shared, 'up');
    await withPools(shared, runs);
  });

  it.each(['"en-x-icu"', '"und-x-icu"', '"C.utf8"'])('may not have collation %s', async (collation) => {
    await setCollation(shared, 'customers', 'name', collation);
    try {
      refusedBySetup(shared, COLUMN_REFUSED);
      await withPools(shared, refusedAtRuntime);
    } finally {
      await setCollation(shared, 'customers', 'name', '"default"');
    }
  });

  // One pool throughout: a column altered while the gateway runs is seen by the next request.
  it('is checked again on every transaction, for every text column', async () => {
    expect(textColumns).toHaveLength(9);
    await withPools(shared, async (pools) => {
      for (const [table, column] of textColumns) {
        await runs(pools);
        await setCollation(shared, table, column, '"en-x-icu"');
        expect(await sqlstate(pools.analytics.readOnly((q) => q('SELECT 1'))), `${table}.${column}`).toBe(
          ANALYTICS_COLLATION_UNSAFE,
        );
        await setCollation(shared, table, column, '"default"');
      }
      await runs(pools);
    });
  });

  it('cannot be altered between the check and the statements of a transaction', async () => {
    await withPools(shared, (pools) =>
      pools.analytics.readOnly(async () => {
        const altered = withClient(shared.admin('gatekeeper_analytics'), async (c) => {
          await c.query("SET lock_timeout = '200ms'");
          // The last table by name, not read by this transaction.
          await c.query('ALTER TABLE analytics.support_metrics ALTER COLUMN subject TYPE text COLLATE "en-x-icu"');
        });
        expect(await sqlstate(altered)).toBe('55P03');
      }),
    );
  });
});

describe('the query tool on a C database', () => {
  beforeAll(async () => {
    await prepareDatabase();
    await onAnalytics(
      shared,
      `INSERT INTO analytics.orders (id, customer_id, status, amount_cents, memo, ordered_at)
       SELECT g, 1, 'dashes', 1, repeat(U&'\\2010', 1999) || chr(33 + g * 7 % 90), now()
         FROM generate_series(10000, 11999) g`,
    );
  });

  it('runs the slow comparison of the review quickly', async () => {
    await withPools(shared, async (pools) => {
      const outcome = await query(pools, SLOW_TEXT_COMPARISON.sql, SLOW_TEXT_COMPARISON.params);
      expect(outcome.isError, outcome.text).toBe(false);
      // Byte order: ',' is below '.'.
      expect(outcome.text).toContain('"c19":true');
      expect(outcome.ms).toBeLessThan(FAST_MS);
    });
  });

  it.each([
    'SELECT id FROM orders ORDER BY memo LIMIT 100',
    'SELECT id FROM orders ORDER BY memo DESC, status LIMIT 1000',
    "SELECT count(*) FROM orders GROUP BY memo ORDER BY count(*) DESC LIMIT 100",
  ])('sorts long stored runs of one character quickly: %s', async (sql) => {
    await withPools(shared, async (pools) => {
      const outcome = await query(pools, sql);
      expect(outcome.isError, outcome.text).toBe(false);
      expect(outcome.ms).toBeLessThan(FAST_MS);
    });
  });

  it('orders uppercase before lowercase, by bytes', async () => {
    await onAnalytics(shared, "UPDATE analytics.customers SET name = CASE id WHEN 1 THEN 'apple' ELSE 'Zebra' END");
    await withPools(shared, async (pools) => {
      const outcome = await query(pools, 'SELECT name FROM customers WHERE id IN (1, 2) ORDER BY name');
      expect((JSON.parse(outcome.text) as { rows: unknown }).rows).toEqual([{ name: 'Zebra' }, { name: 'apple' }]);
    });
  });

  it.each([
    'SELECT name COLLATE "en_US" FROM customers',
    'SELECT name FROM customers ORDER BY name COLLATE "en-x-icu"',
    'SELECT id FROM customers WHERE name COLLATE "und-x-icu" > \'a\'',
  ])('refuses an explicit COLLATE with SQL_GUARD_REJECTED: %s', async (sql) => {
    await withPools(shared, async (pools) => {
      expect(await query(pools, sql)).toMatchObject({ isError: true, text: '{"code":"SQL_GUARD_REJECTED"}' });
    });
  });
});

/**
 * A real linguistic libc locale, built in a temporary directory and given to a server of its own
 * through LOCPATH. Skipped where the locale sources or localedef are missing.
 */
const canBuildLocale =
  existsSync('/usr/share/i18n/locales/en_US') && spawnSync('localedef', ['--version']).status === 0;

describe.skipIf(!canBuildLocale)('libc en_US.UTF-8', () => {
  let locales: string;
  let cluster: Cluster | undefined;
  let server: Server;

  beforeAll(async () => {
    locales = mkdtempSync(join(tmpdir(), 'gk-locale-'));
    chmodSync(locales, 0o755);
    const built = spawnSync('localedef', ['-i', 'en_US', '-f', 'UTF-8', join(locales, 'en_US.UTF-8')], {
      encoding: 'utf8',
    });
    if (built.status !== 0) throw new Error(`localedef failed: ${built.stderr}`);
    cluster = startCluster({
      dir: '/tmp/gatekeeper-pg16-locale',
      // Below the ephemeral range (32768 and up on Linux): by now this run has opened many
      // loopback connections, and one that used this port as its own blocks the bind.
      port: 25434,
      binDir: process.env['GATEKEEPER_PG_BIN'] ?? '/usr/lib/postgresql/16/bin',
      env: { LOCPATH: locales },
    });
    const { port, adminUser, adminPassword } = cluster;
    const env = gatewayEnv();
    for (const name of ['ANALYTICS_DATABASE_URL', 'APP_DATABASE_URL']) {
      const url = new URL(env[name]!);
      url.port = String(port);
      env[name] = url.href;
    }
    server = {
      admin: (database) => ({ host: '127.0.0.1', port, database, user: adminUser, password: adminPassword }),
      env: () => env,
      migrateEnv: { PGPORT: String(port), PGUSER: adminUser, PGPASSWORD: adminPassword },
    };
    mustRun(server, 'bootstrap');
    mustRun(server, 'up');
    const { password } = new URL(env['ANALYTICS_DATABASE_URL']!);
    await withClient(server.admin('postgres'), (c) => c.query(`ALTER ROLE gatekeeper_ro PASSWORD '${password}'`));
  }, 120_000);

  afterAll(() => {
    cluster?.stop();
    if (locales) rmSync(locales, { recursive: true, force: true });
  });

  it('is refused as a column collation by db/roles.sql and by the gateway', async () => {
    await onAnalytics(server, "CREATE COLLATION analytics.gk_en (provider = libc, locale = 'en_US.UTF-8')");
    await setCollation(server, 'orders', 'memo', 'analytics.gk_en');
    refusedBySetup(server, COLUMN_REFUSED);
    await withPools(server, refusedAtRuntime);
  });

  it('is refused as the database collation by db/roles.sql and by the gateway', async () => {
    const setup = await recreate(server, "LC_COLLATE 'en_US.UTF-8' LC_CTYPE 'en_US.UTF-8'");
    // The locale really is linguistic here: by bytes, 'B' sorts before 'a'.
    expect((await onAnalytics(server, "SELECT 'a'::text < 'B' AS linguistic")).rows).toEqual([{ linguistic: true }]);
    expect(setup.status).not.toBe(0);
    expect(setup.stderr).toContain(`${ANALYTICS_COLLATION_UNSAFE}: ${DATABASE_REFUSED}`);
    await withPools(server, refusedAtRuntime);
  });
});
