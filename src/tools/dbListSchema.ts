import type { CallToolResult } from '@modelcontextprotocol/server';
import type { AnalyticsDb } from '../db/pools.js';
import type { Logger } from '../log/logger.js';
import { TABLES, TABLE_SCHEMA } from '../policy/sqlGuard.js';
import { failed, ok } from './result.js';

interface ColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
}

export async function dbListSchema(analytics: AnalyticsDb, logger: Logger): Promise<CallToolResult> {
  try {
    const { rows } = await analytics.readOnly((query) =>
      query<ColumnRow>(
        `SELECT table_name, column_name, data_type, is_nullable
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = ANY($2::text[])
          ORDER BY table_name, ordinal_position`,
        [TABLE_SCHEMA, TABLES],
      ),
    );
    return ok({
      schema: TABLE_SCHEMA,
      tables: TABLES.map((name) => ({
        name,
        columns: rows
          .filter((row) => row.table_name === name)
          .map((row) => ({ name: row.column_name, type: row.data_type, nullable: row.is_nullable === 'YES' })),
      })),
    });
  } catch (error) {
    logger.warn('schema listing failed', { code: (error as { code?: unknown }).code });
    return failed('QUERY_FAILED');
  }
}
