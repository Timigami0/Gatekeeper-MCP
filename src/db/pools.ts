/**
 * Gateway connection pools, one per database. Analytics work (gatekeeper_ro) can only run
 * through readOnly(). Approver and token-admin connections are never opened here.
 */
import pg from 'pg';
import type { Config } from '../config/env.js';
import type { Logger } from '../log/logger.js';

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

// SET LOCAL repeats the role defaults in every transaction (spec).
const BEGIN_READ_ONLY = [
  'BEGIN READ ONLY',
  "SET LOCAL statement_timeout = '3000ms'",
  "SET LOCAL lock_timeout = '1000ms'",
  "SET LOCAL idle_in_transaction_session_timeout = '5000ms'",
  'SET LOCAL search_path = analytics',
  // Takes the snapshot. Until then, SET TRANSACTION READ WRITE would still be accepted.
  'SELECT 1',
];

// Command tags of statements that end the transaction (END reports COMMIT, ABORT reports
// ROLLBACK, PREPARE TRANSACTION reports PREPARE).
const ENDS_TRANSACTION = new Set(['COMMIT', 'ROLLBACK', 'PREPARE']);

const CONNECT_TIMEOUT_MS = 5000;

// Only the code and message: pg attaches the client, with its connection settings, to errors.
function logConnectionError(logger: Logger, message: string, error: Error & { code?: string }): void {
  logger.error(message, { code: error.code, message: error.message });
}

function createPool(connectionString: string, config: Config, logger: Logger): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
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
      const client = await pool.connect();
      // The server can end a checked-out session (idle in transaction) between queries.
      const onError = (error: Error) => logConnectionError(logger, 'database connection failed', error);
      client.on('error', onError);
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
        const value = await work(<R extends pg.QueryResultRow>(text: string, values: readonly unknown[] = []) => {
          // One at a time, so each result is checked before the next statement is sent.
          const next = previous.then(() => send<R>(text, values));
          previous = next.catch(() => {});
          return next;
        });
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
        client.release(broken);
      }
    },
    end: () => pool.end(),
  };
}

export function createPools(config: Config, logger: Logger): Pools {
  const analytics = analyticsDb(createPool(config.analyticsDatabaseUrl, config, logger), logger);
  const app = createPool(config.appDatabaseUrl, config, logger);
  return {
    analytics,
    app,
    async end() {
      await Promise.all([analytics.end(), app.end()]);
    },
  };
}
