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

export const MAX_STEPS = 20;
export const MAX_TOOL_UNITS = 100;
export const MAX_EXPORT_COLUMNS = 50;
export const MAX_EXPORT_ROWS = 1000;
const MAX_INT4 = 2_147_483_647;

/** Text that a PostgreSQL text or jsonb column stores unchanged: no NUL, no lone surrogate. */
const storable = (max: number, min = 1) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((value) => value.isWellFormed() && !value.includes('\0'), 'invalid text');

// Integers only: .int() also refuses anything beyond the safe range.
const cell = z.union([storable(MAX_SQL_CHARS, 0), z.number().int(), z.boolean(), z.null()]);

export const updateStatusPayload = z.strictObject({
  status: z.enum(['OPEN', 'IN_REVIEW', 'RESOLVED', 'ESCALATED']),
});

export const exportPayload = z
  .strictObject({
    columns: z.array(storable(128)).min(1).max(MAX_EXPORT_COLUMNS),
    rows: z.array(z.array(cell).max(MAX_EXPORT_COLUMNS)).max(MAX_EXPORT_ROWS),
  })
  .refine(({ columns, rows }) => rows.every((row) => row.length === columns.length), 'row width differs from columns');

const actionFields = {
  actionType: z.enum(['UPDATE_STATUS', 'EXPORT_CSV_DRYRUN']),
  targetId: storable(128),
  targetVersion: z.number().int().min(1).max(MAX_INT4),
  payload: z.union([updateStatusPayload, exportPayload]),
};

export const PAYLOADS = { UPDATE_STATUS: updateStatusPayload, EXPORT_CSV_DRYRUN: exportPayload } as const;

const payloadFitsAction = (value: { actionType: keyof typeof PAYLOADS; payload: unknown }) =>
  PAYLOADS[value.actionType].safeParse(value.payload).success;
const MISFIT = { message: 'payload does not fit actionType', path: ['payload'] };

/** What an approval row freezes, apart from the ids the server supplies. */
export const actionSchema = z.strictObject(actionFields).refine(payloadFitsAction, MISFIT);

export const taskRequestActionInput = z
  .strictObject({ taskId: z.uuid(), ...actionFields })
  .refine(payloadFitsAction, MISFIT);

/** No transition leads out of these (REQ-RUN-008; REJECTED is a reading). */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'COMPLETED', 'HALTED_BUDGET', 'FAILED', 'CANCELLED', 'EXPIRED', 'REJECTED',
]);

export const taskStep = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('QUERY_ANALYTICS'),
    sql: storable(MAX_SQL_CHARS),
    // Stored in jsonb, so strings are held to the same rule as other text.
    params: z
      .array(param)
      .max(MAX_PARAMS)
      .refine((values) => values.every((v) => typeof v !== 'string' || (v.isWellFormed() && !v.includes('\0'))), 'invalid text')
      .default([]),
  }),
  z.strictObject({ type: z.literal('RECORD_FINDING'), finding: storable(MAX_SQL_CHARS) }),
  z.strictObject({ type: z.literal('PROPOSE_ACTION'), ...actionFields }).refine(payloadFitsAction, MISFIT),
]);

export const taskEnqueueInput = z
  .strictObject({
    title: storable(200),
    description: storable(MAX_SQL_CHARS, 0),
    acceptanceCriteria: z.array(storable(500)).min(1).max(20),
    steps: z.array(taskStep).min(1).max(MAX_STEPS),
    maxSteps: z.number().int().min(1).max(MAX_STEPS),
    maxToolUnits: z.number().int().min(1).max(MAX_TOOL_UNITS),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  })
  .refine(({ steps, maxSteps }) => steps.length <= maxSteps, { message: 'more steps than maxSteps', path: ['steps'] });

export const taskGetStatusInput = z.strictObject({ taskId: z.uuid() });
