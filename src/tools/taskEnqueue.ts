/** Records a task and its steps. src/runner/executor.ts runs them. */
import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { z } from 'zod';
import type { Principal } from '../auth/principal.js';
import { canonicalJson } from '../policy/manifest.js';
import type { taskEnqueueInput } from '../policy/schemas.js';
import type { Transact } from '../server.js';
import { refused, succeeded, type ToolOutcome } from './result.js';

/** No duration is specified (TBD); one hour is a reading. The runner enforces it. */
export const TASK_DEADLINE_SECONDS = 3600;

interface TaskRow {
  id: string;
  status: string;
  payload_hash: Buffer;
}

export function taskEnqueue(
  { idempotencyKey, ...task }: z.output<typeof taskEnqueueInput>,
  principal: Principal,
  transact: Transact<ToolOutcome>,
): Promise<ToolOutcome> {
  const hash = createHash('sha256').update(canonicalJson(task), 'utf8').digest();
  return transact(async (client: pg.ClientBase) => {
    // A concurrent insert of the same key makes this wait, then do nothing.
    const inserted = await client.query<TaskRow>(
      `INSERT INTO public.tasks
         (tenant_id, requested_by_token_id, requested_by_actor_id, idempotency_key, payload_hash,
          title, description, acceptance_criteria, max_steps, max_tool_units, deadline_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + make_interval(secs => $11))
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING id, status, payload_hash`,
      [
        principal.tenantId, principal.tokenId, principal.actorId, idempotencyKey, hash,
        task.title, task.description, JSON.stringify(task.acceptanceCriteria), task.maxSteps,
        task.maxToolUnits, TASK_DEADLINE_SECONDS,
      ],
    );
    let [row] = inserted.rows;
    if (row === undefined) {
      const existing = await client.query<TaskRow>(
        'SELECT id, status, payload_hash FROM public.tasks WHERE tenant_id = $1 AND idempotency_key = $2',
        [principal.tenantId, idempotencyKey],
      );
      [row] = existing.rows;
      if (row === undefined) throw new Error('the conflicting task is not there');
      if (!row.payload_hash.equals(hash)) return refused('CONFLICT');
    } else {
      for (const [index, { type, ...input }] of task.steps.entries()) {
        await client.query(
          'INSERT INTO public.task_steps (task_id, step_index, step_type, input) VALUES ($1, $2, $3, $4)',
          [row.id, index, type, JSON.stringify(input)],
        );
      }
    }
    return succeeded({ taskId: row.id, status: row.status });
  });
}
