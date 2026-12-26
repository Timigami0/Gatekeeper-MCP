/**
 * gatekeeper_analytics must compare text byte by byte: collation C or POSIX. Under a linguistic
 * collation, comparing long runs of one character can take many seconds, and statement_timeout
 * does not interrupt it. db/roles.sql refuses such a database at setup; this repeats the check
 * before the statements of every transaction, since a column can be altered while the gateway
 * runs.
 */
import type pg from 'pg';
import { TABLES, TABLE_SCHEMA } from '../policy/sqlGuard.js';

export const ANALYTICS_COLLATION_UNSAFE = 'ANALYTICS_COLLATION_UNSAFE';

const tables = TABLES.map((name) => `${TABLE_SCHEMA}.${name}`);

/**
 * Held until the transaction ends, so that no ALTER TABLE can change a collation between the
 * check and the statements. Reading the tables takes the same lock anyway.
 */
export const LOCK_ANALYTICS_TABLES = `LOCK TABLE ${tables.join(', ')} IN ACCESS SHARE MODE`;

// The provider matters as well as the name: a database with the ICU provider can report
// datcollate 'C' and still compare by ICU rules. Collation provider 'd' is the database default.
const CHECK = `
  SELECT EXISTS (
           SELECT 1 FROM pg_catalog.pg_database
            WHERE datname = pg_catalog.current_database()
              AND datlocprovider = 'c'
              AND datcollate IN ('C', 'POSIX')
         )
     AND NOT EXISTS (
           SELECT 1
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_collation l ON l.oid = a.attcollation
            WHERE a.attrelid = ANY (ARRAY[${tables.map((name) => `'${name}'`).join(', ')}]::pg_catalog.regclass[])
              AND a.attnum > 0 AND NOT a.attisdropped
              AND NOT (l.collprovider = 'd' OR (l.collprovider = 'c' AND l.collcollate IN ('C', 'POSIX')))
         ) AS safe`;

/** Throws unless the database and every column of the allowlisted tables use C or POSIX. */
export async function assertByteOrderCollation(client: pg.ClientBase): Promise<void> {
  const { rows } = await client.query<{ safe: boolean }>(CHECK);
  if (rows[0]?.safe !== true) {
    throw Object.assign(new Error('gatekeeper_analytics does not use collation C or POSIX'), {
      code: ANALYTICS_COLLATION_UNSAFE,
    });
  }
}
