/**
 * Gateway connection pools, one per database. Analytics work (gatekeeper_ro) can only run
 * through readOnly(). Approver and token-admin connections are never opened here.
 */
import type { Duplex } from 'node:stream';
import pg from 'pg';
import type { Config } from '../config/env.js';
import type { Logger } from '../log/logger.js';
import { assertByteOrderCollation, LOCK_ANALYTICS_TABLES } from './collationCheck.js';

export type ReadOnlyQuery = <R extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  values?: readonly unknown[],
) => Promise<pg.QueryResult<R>>;

export interface AnalyticsDb {
  readOnly<T>(work: (query: ReadOnlyQuery) => Promise<T>): Promise<T>;
  end(): Promise<void>;
}

export interface Pools {
  readonly analytics: AnalyticsDb;
  readonly app: pg.Pool;
  end(): Promise<void>;
}

// SET LOCAL repeats the role defaults in every transaction (spec). temp_file_limit is not
// here: only a superuser may set it, so it stays a role setting.
const BEGIN_READ_ONLY = [
  'BEGIN READ ONLY',
  "SET LOCAL statement_timeout = '3000ms'",
  "SET LOCAL lock_timeout = '1000ms'",
  "SET LOCAL idle_in_transaction_session_timeout = '5000ms'",
  'SET LOCAL search_path = analytics',
  // The guard's parser reads strings this way. The role can change its own default.
  'SET LOCAL standard_conforming_strings = on',
  "SET LOCAL work_mem = '4MB'",
  'SET LOCAL max_parallel_workers_per_gather = 0',
  'SET LOCAL enable_hashjoin = off',
  // Before the collation check, which has to stay true for the whole transaction.
  LOCK_ANALYTICS_TABLES,
];

// Command tags of statements that end the transaction (END reports COMMIT, ABORT reports
// ROLLBACK, PREPARE TRANSACTION reports PREPARE).
const ENDS_TRANSACTION = new Set(['COMMIT', 'ROLLBACK', 'PREPARE']);

const CONNECT_TIMEOUT_MS = 5000;

/** Analytics sessions at once: each can use much memory, so there are few (see deploy/). */
export const ANALYTICS_POOL_MAX = 2;
/**
 * The longest a request waits for one of them, and the longest a new connection may take.
 * Above the 3 s statement_timeout, so that a request queued behind one slow statement runs.
 */
export const ANALYTICS_WAIT_TIMEOUT_MS = 5000;
export const ANALYTICS_IDLE_TIMEOUT_MS = 10_000;
export const APP_TIMEOUT_MS = 5000;

// What pg-pool says when a queued request runs out of time. It sets no code.
const QUEUE_TIMEOUT_MESSAGE = 'timeout exceeded when trying to connect';

async function checkOut(pool: pg.Pool): Promise<pg.PoolClient> {
  try {
    return await pool.connect();
  } catch (error) {
    if ((error as Error).message !== QUEUE_TIMEOUT_MESSAGE) throw error;
    throw Object.assign(new Error('no analytics connection became free in time'), { code: 'POOL_LIMIT' });
  }
}

/**
 * The most one read-only transaction may receive from the server. The row and byte caps of
 * a tool apply only after the driver has buffered the whole result, so this is what bounds
 * the gateway's memory.
 */
export const MAX_RECEIVED_BYTES = 16 * 1024 * 1024;

// Only the code and message: pg attaches the client, with its connection settings, to errors.
function logConnectionError(logger: Logger, message: string, error: Error & { code?: string }): void {
  logger.error(message, { code: error.code, message: error.message });
}

// date, timestamp, timestamptz and interval stay as the server's text. The driver would
// otherwise turn them into objects, shifting a date by the local time zone.
const TEXT_TYPES = new Set([1082, 1114, 1184, 1186]);
const ANALYTICS_TYPES: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    TEXT_TYPES.has(oid) ? (value: string) => value : pg.types.getTypeParser(oid, format as 'text')) as typeof pg.types.getTypeParser,
};

function createPool(connectionString: string, config: Config, logger: Logger, limits: pg.PoolConfig = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    ...limits,
    // The driver does not use TLS unless told to. An sslmode in the URL takes precedence.
    ...(config.isDevelopment ? {} : { ssl: { rejectUnauthorized: true } }),
  });
  // Without a listener, a dropped idle connection would end the process.
  pool.on('error', (error) => logConnectionError(logger, 'idle database connection failed', error));
  return pool;
}

function analyticsDb(pool: pg.Pool, logger: Logger): AnalyticsDb {
  return {
    async readOnly(work) {
      const client = await checkOut(pool);
      // The server can end a checked-out session (idle in transaction) between queries.
      const onError = (error: Error) => logConnectionError(logger, 'database connection failed', error);
      client.on('error', onError);
      // Counted as the bytes arrive, so an oversized result is cut off while it streams.
      const { stream } = (client as unknown as { connection: { stream: Duplex } }).connection;
      let received = 0;
      const meter = (chunk: Buffer) => {
        received += chunk.length;
        if (received > MAX_RECEIVED_BYTES) {
          stream.destroy(Object.assign(new Error('result too large'), { code: 'RESULT_TOO_LARGE' }));
        }
      };
      stream.on('data', meter);
      let open = true;
      // Set after a failed statement or one that ended the transaction. Nothing more is sent.
      let failed = false;
      let escaped = false;
      let previous: Promise<unknown> = Promise.resolve();
      const send = async <R extends pg.QueryResultRow>(text: string, values: readonly unknown[]) => {
        if (!open || failed) throw new Error('read-only transaction is already closed');
        // The extended protocol refuses several statements in one query.
        const query = { text, values: [...values], queryMode: 'extended' };
        let result: pg.QueryResult<R>;
        try {
          result = await client.query<R>(query);
        } catch (error) {
          // A failed COMMIT also leaves the session outside any transaction.
          failed = true;
          throw error;
        }
        if (ENDS_TRANSACTION.has(result.command)) {
          failed = escaped = true;
          throw new Error('the read-only transaction was ended by a statement');
        }
        return result;
      };
      let broken = true;
      try {
        for (const statement of BEGIN_READ_ONLY) await client.query(statement);
        // Fails closed: the callback does not run. Its query also takes the snapshot, until
        // which SET TRANSACTION READ WRITE would still be accepted.
        await assertByteOrderCollation(client);
        const value = await work(<R extends pg.QueryResultRow>(text: string, values: readonly unknown[] = []) => {
          // One at a time, so each result is checked before the next statement is sent.
          const next = previous.then(() => send<R>(text, values));
          previous = next.catch(() => {});
          return next;
        });
        // Statements the callback queued and did not await are checked too. Those not yet
        // sent are refused.
        open = false;
        await previous;
        // A callback that caught the refusal still does not get a successful result.
        if (escaped) throw new Error('the read-only transaction was ended by a statement');
        return value;
      } finally {
        open = false;
        await previous;
        try {
          if (!escaped) {
            // Nothing is ever committed. DISCARD ALL drops what a rollback keeps, such as
            // advisory locks, before the next borrower gets the session.
            await client.query('ROLLBACK');
            await client.query('DISCARD ALL');
            broken = false;
          }
        } catch {
          // The session is destroyed below.
        }
        client.off('error', onError);
        stream.off('data', meter);
        client.release(broken);
      }
    },
    end: () => pool.end(),
  };
}

export function createPools(config: Config, logger: Logger): Pools {
  const analyticsPool = createPool(config.analyticsDatabaseUrl, config, logger, {
    types: ANALYTICS_TYPES,
    max: ANALYTICS_POOL_MAX,
    connectionTimeoutMillis: ANALYTICS_WAIT_TIMEOUT_MS,
    idleTimeoutMillis: ANALYTICS_IDLE_TIMEOUT_MS,
  });
  const analytics = analyticsDb(analyticsPool, logger);
  // A lock or statement that hangs ends as an error, so the caller fails closed.
  const app = createPool(config.appDatabaseUrl, config, logger, {
    statement_timeout: APP_TIMEOUT_MS,
    lock_timeout: APP_TIMEOUT_MS,
    idle_in_transaction_session_timeout: APP_TIMEOUT_MS,
  });
  return {
    analytics,
    app,
    async end() {
      await Promise.all([analytics.end(), app.end()]);
    },
  };
}
