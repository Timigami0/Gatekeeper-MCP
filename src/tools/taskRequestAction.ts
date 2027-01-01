/**
 * Freezes one proposed action for a human operator. Nothing is applied here, and the
 * one-time token goes to the inbox only: the caller gets the approval id.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { z } from 'zod';
import { hashToken, type Principal } from '../auth/principal.js';
import type { Logger } from '../log/logger.js';
import { exportSummary, payloadHash, type ExportPayload } from '../policy/approval.js';
import type { taskRequestActionInput } from '../policy/schemas.js';
import type { Transact } from '../server.js';
import { checkInbox, writeInbox } from './inbox.js';
import { refused, succeeded, type ToolOutcome } from './result.js';

/** OQ13: the states that accept a request. Every other one, terminal ones included, refuses. */
const ACCEPTING = new Set(['PENDING', 'RUNNING']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RequestDeps {
  readonly principal: Principal;
  readonly transact: Transact<ToolOutcome>;
  readonly logger: Logger;
  readonly inboxDir?: string | undefined;
  readonly afterTaskLock?: () => Promise<void>;
}

interface TaskRow {
  id: string;
  tenant_id: string;
  status: string;
  requested_by_token_id: string | null;
  requested_by_actor_id: string;
}

export interface ActionRequest {
  readonly actionType: 'UPDATE_STATUS' | 'EXPORT_CSV_DRYRUN';
  readonly targetId: string;
  readonly targetVersion: number;
  readonly payload: unknown;
}

/** The task a caller has already locked, as the database returns it. */
export interface LockedTask {
  readonly id: string;
  readonly tenant_id: string;
  readonly requested_by_actor_id: string;
}

export interface FrozenAction {
  readonly approvalId: string;
  /**
   * Inside the caller's transaction, with the task row locked: stores the pending approval and
   * moves the task to AWAITING_APPROVAL. Resolves to the inbox file, which may be written only
   * once the transaction has committed, or to a refusal code with nothing written.
   */
  freeze(client: pg.ClientBase, task: LockedTask): Promise<{ file: Record<string, unknown> } | { refusal: string }>;
}

/** What the tool and the runner's PROPOSE_ACTION step share. */
export function prepareAction({ actionType, targetId, targetVersion, payload }: ActionRequest): FrozenAction | { refusal: string } {
  const summary = actionType === 'EXPORT_CSV_DRYRUN' ? exportSummary(payload as ExportPayload) : null;
  if (summary === undefined) return { refusal: 'EXPORT_TOO_LARGE' };
  const approvalId = randomUUID();
  // Single use. Only its hash is stored.
  const token = randomBytes(32).toString('base64url');
  return {
    approvalId,
    async freeze(client, task) {
      if (actionType === 'UPDATE_STATUS') {
        const ticket = UUID.test(targetId)
          ? await client.query('SELECT 1 FROM public.ops_tickets WHERE id = $1 AND tenant_id = $2', [targetId, task.tenant_id])
          : undefined;
        if (ticket?.rowCount !== 1) return { refusal: 'NOT_FOUND' };
      }
      const hash = payloadHash({ actionType, targetId, targetVersion, taskId: task.id, tenantId: task.tenant_id, payload });
      const inserted = await client.query<{ expires_at: Date }>(
        `INSERT INTO public.approvals
           (id, tenant_id, task_id, action_type, target_id, target_version, frozen_payload_json,
            payload_hash, token_hash, result_summary)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING expires_at`,
        [
          approvalId, task.tenant_id, task.id, actionType, targetId, targetVersion, JSON.stringify(payload),
          hash, hashToken(token), summary === null ? null : JSON.stringify(summary),
        ],
      );
      await client.query("UPDATE public.tasks SET status = 'AWAITING_APPROVAL' WHERE id = $1", [task.id]);
      return {
        file: {
          approvalId,
          token,
          actionType,
          targetId,
          targetVersion,
          taskId: task.id,
          tenantId: task.tenant_id,
          requestedBy: task.requested_by_actor_id,
          frozenPayload: payload,
          payloadHash: hash.toString('hex'),
          expiresAt: inserted.rows[0]!.expires_at.toISOString(),
        },
      };
    },
  };
}

export async function taskRequestAction(
  { taskId, ...action }: z.output<typeof taskRequestActionInput>,
  { principal, transact, logger, inboxDir, afterTaskLock }: RequestDeps,
): Promise<ToolOutcome> {
  let inbox: string;
  try {
    inbox = checkInbox(inboxDir);
  } catch (error) {
    logger.error('approval inbox unusable', { code: (error as { code?: unknown }).code });
    return refused('INBOX_UNAVAILABLE');
  }
  const prepared = prepareAction(action);
  if ('refusal' in prepared) return refused(prepared.refusal);
  const { approvalId } = prepared;
  let file: Record<string, unknown> | undefined;
  let previousStatus = '';

  const requested = await transact(async (client: pg.ClientBase) => {
    const found = await client.query<TaskRow>(
      `SELECT id, tenant_id, status, requested_by_token_id, requested_by_actor_id
         FROM public.tasks WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
      [taskId, principal.tenantId],
    );
    const [task] = found.rows;
    if (task === undefined) return refused('NOT_FOUND');
    await afterTaskLock?.();
    // The approval recheck follows the task's requester, so only that requester may ask.
    if (task.requested_by_token_id !== principal.tokenId || task.requested_by_actor_id !== principal.actorId) {
      return refused('FORBIDDEN');
    }
    if (!ACCEPTING.has(task.status)) return refused('TASK_NOT_ACCEPTING');
    const frozen = await prepared.freeze(client, task);
    if ('refusal' in frozen) return refused(frozen.refusal);
    previousStatus = task.status;
    file = frozen.file;
    return succeeded({ approvalId });
  });
  if (requested.outcome !== 'OK' || file === undefined) return requested;

  try {
    // Only now: a file never exists for a row that was not committed.
    writeInbox(inbox, approvalId, file);
    return requested;
  } catch (error) {
    logger.error('approval inbox write failed', { code: (error as { code?: unknown }).code });
  }
  // The token is lost, so the approval can never be used. Put the task back.
  return transact(async (client) => {
    await client.query('SELECT 1 FROM public.tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await client.query(
      "UPDATE public.tasks SET status = $2 WHERE id = $1 AND status = 'AWAITING_APPROVAL'",
      [taskId, previousStatus],
    );
    return refused('INBOX_UNAVAILABLE');
  });
}
