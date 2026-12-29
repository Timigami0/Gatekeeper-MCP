/** Strict tool input schemas: an unknown key or an out-of-range value is refused. */
import { z } from 'zod';

export const MAX_SQL_CHARS = 2000;
export const MAX_PARAMS = 20;
export const MAX_ROWS = 100;
export const DEFAULT_MAX_ROWS = 50;

const param = z.union([
  z.string().max(MAX_SQL_CHARS),
  // A larger integer has already lost precision in JSON parsing.
  z.number().refine((value) => !Number.isInteger(value) || Number.isSafeInteger(value), 'unsafe integer'),
  z.boolean(),
  z.null(),
]);

export const dbListSchemaInput = z.strictObject({});

export const dbQueryReadonlyInput = z.strictObject({
  sql: z.string().min(1).max(MAX_SQL_CHARS),
  params: z.array(param).max(MAX_PARAMS).default([]),
  maxRows: z.number().int().min(1).max(MAX_ROWS).default(DEFAULT_MAX_ROWS),
});
