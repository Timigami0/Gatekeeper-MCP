/**
 * npm run cancel -- <taskId>
 *
 * Cancels one unfinished task, as gatekeeper_approver: the existing operator role that may
 * update tasks.status and append audit rows. Like approval it needs ADMIN_APPROVE_SECRET,
 * from the environment or a hidden prompt, never argv (OP10). Only the status changes: the
 * lease stays, and the runner's commit requires status RUNNING.
 */
import { randomUUID } from 'node:crypto';
import { loadApproverConfig, verifySecret } from '../config/approverEnv.js';
import { appendAuditInTransaction, hashArgs, inTransaction } from '../policy/audit.js';
import { TERMINAL_STATUSES } from '../policy/schemas.js';
import { Refusal, isMain, runCli, sayTo, secretFrom, withDatabase, type SecretInput } from './common.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CancelIo extends SecretInput {
  readonly argv: readonly string[];
  /** A test seam, not an option: a pause once the task row is locked. */
  readonly afterTaskLock?: () => Promise<void>;
}

export async function runCancel(io: CancelIo): Promise<void> {
  // One argument only. A further one may well be the secret, and nothing is echoed.
  const [taskId, ...rest] = io.argv;
  if (taskId === undefined || rest.length > 0 || !UUID.test(taskId)) throw new Refusal('USAGE_ERROR');
  const config = loadApproverConfig(io.env);
  const secret = await secretFrom(io, 'ADMIN_APPROVE_SECRET');
  if (secret === '' || !verifySecret(secret, config.secretHash)) throw new Refusal('APPROVAL_SECRET_INVALID');

  await withDatabase(config, (client) =>
    inTransaction(client, async () => {
      const started = process.hrtime.bigint();
      // The lock comes first, as in approval and in every runner write.
      const task = (
        await client.query<{ tenant_id: string; status: string }>(
          'SELECT tenant_id, status FROM public.tasks WHERE id = $1 FOR UPDATE',
          [taskId],
        )
      ).rows[0];
      if (task === undefined) throw new Refusal('NOT_FOUND');
      await io.afterTaskLock?.();
      if (TERMINAL_STATUSES.has(task.status)) throw new Refusal('TASK_TERMINAL');
      await client.query("UPDATE public.tasks SET status = 'CANCELLED' WHERE id = $1", [taskId]);
      await appendAuditInTransaction(client, config.auditHmacKey, {
        traceId: randomUUID(),
        tenantId: task.tenant_id,
        actorId: config.operatorId,
        tokenId: null,
        toolName: 'cancel',
        argsHmac: hashArgs(config.auditHmacKey, { taskId: taskId.toLowerCase() }),
        durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
        outcome: 'OK',
        riskFlags: [],
      });
    }),
  );
  io.say(JSON.stringify({ taskId: taskId.toLowerCase(), status: 'CANCELLED' }));
}

if (isMain(import.meta.url)) {
  await runCli(() =>
    runCancel({
      argv: process.argv.slice(2),
      env: process.env,
      stdin: process.stdin,
      isTTY: process.stdin.isTTY === true,
      say: sayTo(process.stderr),
    }),
  );
}
