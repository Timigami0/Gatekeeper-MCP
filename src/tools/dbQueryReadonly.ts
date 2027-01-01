import type { z } from 'zod';
import type { AnalyticsDb } from '../db/pools.js';
import type { Logger } from '../log/logger.js';
import { detectInjection } from '../policy/injection.js';
import type { dbQueryReadonlyInput } from '../policy/schemas.js';
import { SqlGuardError, guardSql } from '../policy/sqlGuard.js';
import { refused, succeeded, type ToolOutcome } from './result.js';
import { capRows } from './rowCap.js';

export async function dbQueryReadonly(
  { sql, params, maxRows }: z.output<typeof dbQueryReadonlyInput>,
  analytics: AnalyticsDb,
  logger: Logger,
): Promise<ToolOutcome> {
  try {
    const statement = await guardSql(sql, params.length, maxRows);
    const result = await analytics.readOnly((query) => query(statement, params));
    // Rows are keyed by column name, so a repeated name would silently drop a value.
    if (new Set(result.fields.map((field) => field.name)).size !== result.fields.length) {
      return refused('DUPLICATE_COLUMN_NAME');
    }
    const capped = capRows(result.rows, maxRows);
    // What is scanned is what is returned, and it is returned unchanged.
    const riskFlags = detectInjection(capped.rows);
    return succeeded({ trust: 'untrusted_db_content', riskFlags, ...capped }, riskFlags);
  } catch (error) {
    if (error instanceof SqlGuardError) return refused(error.code);
    // The SQLSTATE alone: the message can quote row values.
    const { code } = error as { code?: unknown };
    logger.warn('query failed', { code });
    return refused(code === 'RESULT_TOO_LARGE' ? 'RESULT_TOO_LARGE' : 'QUERY_FAILED');
  }
}
