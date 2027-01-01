/** One task of the caller's tenant. No token, token id or hash column is ever selected. */
import type pg from 'pg';
import type { z } from 'zod';
import type { Principal } from '../auth/principal.js';
import { detectInjection } from '../policy/injection.js';
import type { taskGetStatusInput } from '../policy/schemas.js';
import { refused, succeeded, type ToolOutcome } from './result.js';

export const REDACTED_WITHOUT_READ_DB = 'REDACTED';

export async function taskGetStatus(
  { taskId }: z.output<typeof taskGetStatusInput>,
  principal: Principal,
  app: pg.Pool,
): Promise<ToolOutcome> {
  const tasks = await app.query<{ id: string; status: string; max_steps: number; max_tool_units: number; tool_units_used: number }>(
    `SELECT id, status, max_steps, max_tool_units, tool_units_used
       FROM public.tasks WHERE id = $1 AND tenant_id = $2`,
    [taskId, principal.tenantId],
  );
  const [task] = tasks.rows;
  if (task === undefined) return refused('NOT_FOUND');
  const steps = await app.query<{ step_index: number; step_type: string; output: unknown; finished: boolean }>(
    `SELECT step_index, step_type, output, finished_at IS NOT NULL AS finished
       FROM public.task_steps WHERE task_id = $1 ORDER BY step_index`,
    [task.id],
  );
  const approvals = await app.query<{ id: string; action_type: string; status: string; expired: boolean; result_summary: unknown }>(
    `SELECT id, action_type, status, expires_at <= now() AS expired, result_summary
       FROM public.approvals WHERE task_id = $1 AND tenant_id = $2 ORDER BY created_at, id`,
    [task.id, principal.tenantId],
  );
  // SD1 and OP5: what may derive from the database needs read:db. Every step output is
  // withheld, not only a query's: a later step can quote an earlier one.
  const visible = (value: unknown) =>
    value === null || principal.scopes.has('read:db') ? value : REDACTED_WITHOUT_READ_DB;
  const body = {
    taskId: task.id,
    status: task.status,
    maxSteps: task.max_steps,
    maxToolUnits: task.max_tool_units,
    toolUnitsUsed: task.tool_units_used,
    steps: steps.rows.map((step) => ({
      stepIndex: step.step_index,
      type: step.step_type,
      finished: step.finished,
      output: visible(step.output),
    })),
    approvals: approvals.rows.map((approval) => ({
      approvalId: approval.id,
      actionType: approval.action_type,
      // The runner's role cannot write approvals, so a lapsed one is reported from its expiry.
      status: approval.status === 'PENDING' && approval.expired ? 'EXPIRED' : approval.status,
      expired: approval.expired,
      resultSummary: visible(approval.result_summary),
    })),
  };
  const riskFlags = detectInjection([...body.steps, ...body.approvals]);
  return succeeded({ trust: 'untrusted_db_content', riskFlags, ...body }, riskFlags);
}
