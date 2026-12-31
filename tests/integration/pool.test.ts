/** The analytics pool holds few sessions. More requests queue for a bounded time. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import {
  ANALYTICS_IDLE_TIMEOUT_MS,
  ANALYTICS_POOL_MAX,
  ANALYTICS_WAIT_TIMEOUT_MS,
  createPools,
  type Pools,
} from '../../src/db/pools.js';
import { createLogger } from '../../src/log/logger.js';
import { dbQueryReadonly } from '../../src/tools/dbQueryReadonly.js';
import { gatewayEnv, prepareDatabase } from './gateway.js';
import { connection, resetCluster, sqlstate, withClient } from './helpers.js';

let pools: Pools;
let logged: { data?: { code?: string } }[] = [];
const logger = createLogger((line) => logged.push(JSON.parse(line)));

beforeAll(async () => {
  await prepareDatabase();
});

afterAll(async () => {
  await resetCluster();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const sessions = () =>
  withClient(connection('postgres'), async (admin) => {
    const result = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'gatekeeper_ro'",
    );
    return result.rows[0]!.n;
  });

/** Runs the work on a pool of its own and returns the most gatekeeper_ro sessions seen meanwhile. */
async function watched(work: () => Promise<void>): Promise<number> {
  // Sessions of an earlier pool may take a moment to leave.
  for (let i = 0; i < 100 && (await sessions()) > 0; i += 1) await sleep(50);
  expect(await sessions()).toBe(0);
  pools = createPools(loadConfig(gatewayEnv()), logger);
  let most = 0;
  let done = false;
  const sampler = withClient(connection('postgres'), async (admin) => {
    while (!done) {
      const result = await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'gatekeeper_ro'",
      );
      most = Math.max(most, result.rows[0]!.n);
      await sleep(20);
    }
  });
  try {
    await work();
  } finally {
    done = true;
    await sampler;
    await pools.end();
  }
  return most;
}

/** Holds a session, sending a statement now and then so that the server does not end it. */
function holder() {
  let release = false;
  const finished = pools.analytics.readOnly(async (query) => {
    while (!release) {
      await query('SELECT 1');
      await sleep(100);
    }
    return 'held';
  });
  return { finished, release: () => (release = true) };
}

async function timed(action: Promise<unknown>) {
  const started = performance.now();
  const code = await sqlstate(action);
  return { code, ms: performance.now() - started };
}

const one = () => pools.analytics.readOnly((q) => q('SELECT 1 AS one'));

describe('analytics pool', () => {
  it('has these bounds, the wait longer than the statement timeout', () => {
    expect(ANALYTICS_POOL_MAX).toBe(2);
    expect(ANALYTICS_WAIT_TIMEOUT_MS).toBe(5000);
    expect(ANALYTICS_IDLE_TIMEOUT_MS).toBe(10_000);
  });

  it('queues what is over the cap and runs it when a session is free', { timeout: 20_000 }, async () => {
    const most = await watched(async () => {
      const held = [holder(), holder()];
      let ran = 0;
      const queued = Array.from({ length: 4 }, () => one().then(() => (ran += 1)));
      await sleep(1000);
      expect(ran).toBe(0);
      for (const h of held) h.release();
      await Promise.all([...queued, ...held.map((h) => h.finished)]);
      expect(ran).toBe(4);
    });
    expect(most).toBe(2);
  });

  it('fails a request with POOL_LIMIT after the wait bound and stays usable', { timeout: 30_000 }, async () => {
    const most = await watched(async () => {
      const held = [holder(), holder()];
      try {
        const refused = await Promise.all([timed(one()), timed(one()), timed(one())]);
        for (const { code, ms } of refused) {
          expect(code).toBe('POOL_LIMIT');
          expect(ms).toBeGreaterThan(ANALYTICS_WAIT_TIMEOUT_MS - 100);
          expect(ms).toBeLessThan(ANALYTICS_WAIT_TIMEOUT_MS + 1000);
        }
        // Through the tool the caller learns only that it failed; the log has the code.
        logged = [];
        const { result } = await dbQueryReadonly({ sql: 'SELECT 1', params: [], maxRows: 1 }, pools.analytics, logger);
        expect(result).toMatchObject({ isError: true, content: [{ text: '{"code":"QUERY_FAILED"}' }] });
        expect(logged).toEqual([expect.objectContaining({ data: { code: 'POOL_LIMIT' } })]);
      } finally {
        for (const h of held) h.release();
      }
      expect(await Promise.all(held.map((h) => h.finished))).toEqual(['held', 'held']);
      expect(await sqlstate(one())).toBe('ok');
    });
    expect(most).toBe(2);
  });

  it('runs requests queued behind statements that reach statement_timeout', { timeout: 30_000 }, async () => {
    // Eight seeded orders, ten times over: far more rows than 3 s can count.
    const slow = `SELECT count(*) FROM ${Array.from({ length: 10 }, (_, i) => `orders t${i}`).join(', ')}`;
    const most = await watched(async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => timed(pools.analytics.readOnly((q) => q(slow)))),
      );
      // Two run, two wait about 3 s and run, two would have to wait 6 s.
      expect(results.map((r) => r.code).sort()).toEqual(['57014', '57014', '57014', '57014', 'POOL_LIMIT', 'POOL_LIMIT']);
      expect(await sqlstate(one())).toBe('ok');
    });
    expect(most).toBe(2);
  });

  it('closes an idle session after the idle bound', { timeout: 30_000 }, async () => {
    await watched(async () => {
      await one();
      expect(await sessions()).toBe(1);
      await sleep(ANALYTICS_IDLE_TIMEOUT_MS + 1500);
      expect(await sessions()).toBe(0);
    });
  });
});
