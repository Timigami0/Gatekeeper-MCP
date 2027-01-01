/**
 * The bounded task runner. Run as its own process (`tsx src/runner/executor.ts`), with the
 * gateway's configuration and database roles. It polls: it expires tasks whose approval
 * lapsed, claims one task under a lease, and runs its steps one at a time. Nothing is written
 * to stdout.
 *
 * Every status write locks the task row first and checks the status it finds there. A step
 * commits only while the task is RUNNING and this worker's lease (locked_by, attempt,
 * lease_expires_at) still holds. Every execution costs one tool unit, charged before it runs,
 * so a crash cannot run a step for free: tool_units_used, less what the finished steps cost,
 * is how often the current one has run.
 *
 * Side effects of a step are its database rows, committed in one transaction, and for a
 * proposal the inbox file, written only after that commit. A crash in between loses the
 * one-time token, never duplicates it: the approval lapses and the task becomes EXPIRED.
 */
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { ConfigError, loadConfig } from '../config/env.js';
import { createPools, type AnalyticsDb } from '../db/pools.js';
import { createLogger, type Logger } from '../log/logger.js';
import { appendAuditInTransaction, hashArgs, inTransaction, withPoolClient } from '../policy/audit.js';
import { detectInjection } from '../policy/injection.js';
import { DEFAULT_MAX_ROWS, taskStep } from '../policy/schemas.js';
import { dbQueryReadonly } from '../tools/dbQueryReadonly.js';
import { checkInbox, writeInbox } from '../tools/inbox.js';
import { refused, succeeded, type ToolOutcome } from '../tools/result.js';
import { prepareAction, type FrozenAction } from '../tools/taskRequestAction.js';

/** No duration is specified (TBD). Longer than any step can take under the database timeouts. */
export const LEASE_SECONDS = 60;
export const POLL_MS = 1000;
/** The first run and two retries. */
export const MAX_STEP_RUNS = 3;
/** The failures another run could cure. Every other one fails the task at once. */
const RETRIABLE: ReadonlySet<string> = new Set(['QUERY_FAILED', 'INTERNAL_ERROR']);
const MAX_TIMER_MS = 2_147_483_647;

export type StepInput = ReturnType<typeof taskStep.parse>;
export type TaskWrite = 'claim' | 'start' | 'commit' | 'fail' | 'expire';

/** Test seams. No setting or argument of the program reaches them. */
export interface RunnerHooks {
  /** Right after a write has locked the task row, before any other statement. */
  readonly afterTaskLock?: (write: TaskWrite, taskId: string) => Promise<void>;
  /** After a step has run, before its commit transaction begins. */
  readonly beforeCommit?: (taskId: string, stepIndex: number) => Promise<void>;
  /** Runs in place of the step handler, which it may call. */
  readonly runStep?: (step: StepInput, handler: () => Promise<ToolOutcome>, signal: AbortSignal) => Promise<ToolOutcome>;
}

export interface RunnerDeps {
  readonly analytics: AnalyticsDb;
  readonly app: pg.Pool;
  readonly auditKey: Buffer;
  readonly logger: Logger;
  readonly inboxDir?: string | undefined;
  readonly workerId?: string;
  readonly leaseSeconds?: number;
  readonly hooks?: RunnerHooks;
}

export interface Lease {
  readonly taskId: string;
  readonly workerId: string;
  readonly attempt: number;
}

interface Task {
  id: string;
  tenant_id: string;
  status: string;
  requested_by_token_id: string | null;
  requested_by_actor_id: string;
  max_steps: number;
  max_tool_units: number;
  tool_units_used: number;
  locked_by: string | null;
  attempt: number;
  /** Milliseconds to deadline_at; zero or less once it has passed. */
}

const TASK_COLUMNS = `id, tenant_id, status, requested_by_token_id, requested_by_actor_id, max_steps,
  max_tool_units, tool_units_used, locked_by, attempt`;

/** What depends on the time, read only once the locks are held: a wait for one can outlast either. */
interface Clock {
  leased: boolean;
  /** Milliseconds to deadline_at; zero or less once it has passed. */
  remaining_ms: string;
}

type LockedRow = Task & Clock;

async function clockOf(client: pg.ClientBase, taskId: string): Promise<Clock> {
  const { rows } = await client.query<Clock>(
    `SELECT COALESCE(lease_expires_at > clock_timestamp(), false) AS leased,
            floor(extract(epoch FROM deadline_at - clock_timestamp()) * 1000)::bigint AS remaining_ms
       FROM public.tasks WHERE id = $1`,
    [taskId],
  );
  return rows[0]!;
}

interface StepRow {
  step_index: number;
  step_type: string;
  input: unknown;
}

interface Started {
  readonly task: LockedRow;
  readonly row: StepRow;
  /** How often this step has run before. */
  readonly prior: number;
}

const transaction = <T>(deps: RunnerDeps, work: (client: pg.ClientBase) => Promise<T>): Promise<T> =>
  withPoolClient(deps.app, (client) => inTransaction(client, () => work(client)));

/** One transaction that locks the task row before anything else, the audit head included. */
function underTaskLock<T>(
  deps: RunnerDeps,
  write: TaskWrite,
  taskId: string,
  work: (client: pg.ClientBase, task: LockedRow) => Promise<T>,
): Promise<T> {
  return transaction(deps, async (client) => {
    const { rows } = await client.query<Task>(
      `SELECT ${TASK_COLUMNS} FROM public.tasks WHERE id = $1 FOR UPDATE`,
      [taskId],
    );
    const [task] = rows;
    if (task === undefined) throw new Error('the task is gone');
    await deps.hooks?.afterTaskLock?.(write, taskId);
    return work(client, { ...task, ...(await clockOf(client, taskId)) });
  });
}

/** The fencing rule: this worker's claim, still current, on a task that is still RUNNING. */
const holds = (task: LockedRow, lease: Lease): boolean =>
  task.status === 'RUNNING' && task.locked_by === lease.workerId && task.attempt === lease.attempt && task.leased;

/** A row for the task's requester: the runner acts only on their behalf. */
async function audit(
  deps: RunnerDeps,
  client: pg.ClientBase,
  task: Task,
  toolName: string,
  args: unknown,
  outcome: string,
  riskFlags: readonly string[] = [],
): Promise<void> {
  await appendAuditInTransaction(client, deps.auditKey, {
    traceId: randomUUID(),
    tenantId: task.tenant_id,
    actorId: task.requested_by_actor_id,
    tokenId: task.requested_by_token_id,
    toolName,
    argsHmac: hashArgs(deps.auditKey, args),
    durationMs: 0,
    outcome,
    riskFlags,
  });
}

/** The caller holds the row lock and has checked that the status may be left. */
async function finish(
  deps: RunnerDeps,
  client: pg.ClientBase,
  task: Task,
  status: 'COMPLETED' | 'HALTED_BUDGET' | 'FAILED' | 'EXPIRED',
  reason: string,
  /** The step that was refused, when that is what ended the task: the row is its record. */
  stepIndex?: number,
): Promise<void> {
  await client.query('UPDATE public.tasks SET status = $2, locked_by = NULL, lease_expires_at = NULL WHERE id = $1', [
    task.id,
    status,
  ]);
  const toolName = stepIndex === undefined ? 'runner:status' : 'runner:step';
  await audit(deps, client, task, toolName, { taskId: task.id, status, stepIndex: stepIndex ?? null }, reason);
}

/**
 * Moves tasks whose approvals have all lapsed from AWAITING_APPROVAL to EXPIRED. The task row
 * is locked first, as approval does, so an approval in progress is either seen or waited for.
 * The approval rows keep PENDING: this role cannot write them.
 */
export async function expireStale(deps: RunnerDeps): Promise<number> {
  const lapsed = `status = 'AWAITING_APPROVAL'
    AND EXISTS (SELECT 1 FROM public.approvals a WHERE a.task_id = t.id)
    AND NOT EXISTS (SELECT 1 FROM public.approvals a WHERE a.task_id = t.id
                       AND a.status = 'PENDING' AND a.expires_at > clock_timestamp())`;
  const { rows } = await deps.app.query<{ id: string }>(`SELECT t.id FROM public.tasks t WHERE t.${lapsed}`);
  let expired = 0;
  for (const { id } of rows) {
    try {
      expired += await underTaskLock(deps, 'expire', id, async (client, task) => {
        // Asked again under the lock: the task may have been approved or cancelled meanwhile.
        const still = await client.query(`SELECT 1 FROM public.tasks t WHERE t.id = $1 AND t.${lapsed}`, [id]);
        if (task.status !== 'AWAITING_APPROVAL' || still.rowCount !== 1) return 0;
        await finish(deps, client, task, 'EXPIRED', 'APPROVAL_EXPIRED');
        return 1;
      });
    } catch (error) {
      // One task that cannot be written, an audit failure say, must not stop the others.
      deps.logger.error('expiry failed', { code: (error as { code?: unknown }).code });
    }
  }
  return expired;
}

const UNFINISHED = 'SELECT 1 FROM public.task_steps WHERE task_id = $1 AND finished_at IS NULL';

/**
 * Claims the task that has waited longest of those that can move: PENDING, APPROVED, or RUNNING
 * with no live lease. A task waits from its creation, or from the lapse of its lease, so one that
 * is claimed and never committed (its tenant's audit chain is broken, say) goes behind the tasks
 * already waiting. An APPROVED task with no steps left is completed here (DB6); with steps left
 * it runs again. Returns the lease to run under, or undefined.
 */
export async function claim(deps: RunnerDeps): Promise<Lease | undefined> {
  const workerId = deps.workerId ?? randomUUID();
  /** Tasks whose claim failed this time: one that cannot be written must not hold up the rest. */
  const skipped: string[] = [];
  for (;;) {
    let chosen: string | undefined;
    try {
      return await transaction(deps, async (client) => {
        const found = await client.query<Task>(
          `SELECT ${TASK_COLUMNS} FROM public.tasks
            WHERE (status IN ('PENDING', 'APPROVED')
                   OR (status = 'RUNNING' AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())))
              AND NOT (id = ANY($1::uuid[]))
            ORDER BY COALESCE(lease_expires_at, created_at), created_at, id LIMIT 1
            FOR UPDATE SKIP LOCKED`,
          [skipped],
        );
        const [task] = found.rows;
        if (task === undefined) return undefined;
        chosen = task.id;
        await deps.hooks?.afterTaskLock?.('claim', task.id);
        if (task.status === 'APPROVED' && (await client.query(UNFINISHED, [task.id])).rowCount === 0) {
          await finish(deps, client, task, 'COMPLETED', 'OK');
          return undefined;
        }
        const { rows } = await client.query<{ attempt: number }>(
          `UPDATE public.tasks
              SET status = 'RUNNING', locked_by = $2, attempt = attempt + 1,
                  lease_expires_at = clock_timestamp() + make_interval(secs => $3)
            WHERE id = $1 RETURNING attempt`,
          [task.id, workerId, deps.leaseSeconds ?? LEASE_SECONDS],
        );
        return { taskId: task.id, workerId, attempt: rows[0]!.attempt };
      });
    } catch (error) {
      // Before a task was chosen the fault is not one task's.
      if (chosen === undefined) throw error;
      deps.logger.error('claim failed', { code: (error as { code?: unknown }).code });
      skipped.push(chosen);
    }
  }
}

/** The scopes the requester needs for this step (SD1; an export proposal reads data too). */
function neededScopes(type: string, input: unknown): readonly string[] {
  const exports = (input as { actionType?: unknown } | null)?.actionType === 'EXPORT_CSV_DRYRUN';
  return type === 'QUERY_ANALYTICS' || (type === 'PROPOSE_ACTION' && exports) ? ['write:task', 'read:db'] : ['write:task'];
}

/** Why the requester may not run this step, if so. A stdio task has no token row (OQ14). */
async function refusal(client: pg.ClientBase, task: Task, row: StepRow): Promise<string | undefined> {
  const { rows } = await client.query<{ scopes: string[] }>(
    `SELECT scopes FROM public.api_tokens
      WHERE id = $1 AND tenant_id = $2 AND actor_id = $3
        AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
    [task.requested_by_token_id, task.tenant_id, task.requested_by_actor_id],
  );
  const [token] = rows;
  if (token === undefined) return 'REQUESTER_INVALID';
  return neededScopes(row.step_type, row.input).every((scope) => token.scopes.includes(scope)) ? undefined : 'SCOPE_MISSING';
}

/**
 * Everything that has to hold before a step runs, decided and charged in one transaction.
 * Undefined when there is nothing to run: the lease is gone, or the task has just ended.
 */
function startStep(deps: RunnerDeps, lease: Lease): Promise<Started | undefined> {
  return underTaskLock(deps, 'start', lease.taskId, async (client, task) => {
    if (!holds(task, lease)) return undefined;
    const { rows } = await client.query<StepRow>(
      `SELECT step_index, step_type, input FROM public.task_steps
        WHERE task_id = $1 AND finished_at IS NULL ORDER BY step_index LIMIT 1`,
      [task.id],
    );
    const [row] = rows;
    if (row === undefined) {
      await finish(deps, client, task, 'COMPLETED', 'OK');
      return undefined;
    }
    if (BigInt(task.remaining_ms) <= 0n) {
      await finish(deps, client, task, 'FAILED', 'DEADLINE_EXCEEDED');
      return undefined;
    }
    const denied = await refusal(client, task, row);
    if (denied !== undefined) {
      await finish(deps, client, task, 'FAILED', denied, row.step_index);
      return undefined;
    }
    if (task.tool_units_used >= task.max_tool_units || row.step_index >= task.max_steps) {
      await finish(deps, client, task, 'HALTED_BUDGET', 'HALTED_BUDGET');
      return undefined;
    }
    const spent = await client.query<{ units: number }>(
      `SELECT COALESCE(sum(retry_count + 1), 0)::integer AS units
         FROM public.task_steps WHERE task_id = $1 AND finished_at IS NOT NULL`,
      [task.id],
    );
    const prior = Math.max(0, task.tool_units_used - spent.rows[0]!.units);
    if (prior >= MAX_STEP_RUNS) {
      await finish(deps, client, task, 'FAILED', 'RETRIES_EXHAUSTED');
      return undefined;
    }
    await client.query(
      `UPDATE public.tasks
          SET tool_units_used = tool_units_used + 1,
              lease_expires_at = clock_timestamp() + make_interval(secs => $2)
        WHERE id = $1`,
      [task.id, deps.leaseSeconds ?? LEASE_SECONDS],
    );
    await client.query('UPDATE public.task_steps SET retry_count = $3 WHERE task_id = $1 AND step_index = $2', [
      task.id,
      row.step_index,
      prior,
    ]);
    return { task, row, prior };
  });
}

interface Ran {
  readonly result: ToolOutcome;
  /** Set for a proposal: what the commit has to freeze. */
  readonly action?: FrozenAction;
}

/** The step's own work. It writes nothing: that is left to the commit. */
async function handle(deps: RunnerDeps, step: StepInput): Promise<Ran> {
  switch (step.type) {
    case 'QUERY_ANALYTICS':
      // The tool itself: the same SQL guard, role, read-only transaction, caps and flags.
      return {
        result: await dbQueryReadonly({ sql: step.sql, params: step.params, maxRows: DEFAULT_MAX_ROWS }, deps.analytics, deps.logger),
      };
    case 'RECORD_FINDING':
      return { result: succeeded({ finding: step.finding }, detectInjection([{ finding: step.finding }])) };
    case 'PROPOSE_ACTION': {
      try {
        checkInbox(deps.inboxDir);
      } catch (error) {
        deps.logger.error('approval inbox unusable', { code: (error as { code?: unknown }).code });
        return { result: refused('INBOX_UNAVAILABLE') };
      }
      const prepared = prepareAction(step);
      if ('refusal' in prepared) return { result: refused(prepared.refusal) };
      return { result: succeeded({ approvalId: prepared.approvalId }), action: prepared };
    }
  }
}

/** The step, cut off at the deadline. The database timeouts end what is left running. */
async function execute(deps: RunnerDeps, { task, row }: Started): Promise<Ran> {
  // The row is data another role could have written: held to the enqueue rules again.
  const parsed = taskStep.safeParse({ ...(row.input as object), type: row.step_type });
  if (!parsed.success) return { result: refused('STEP_INPUT_INVALID') };
  const signal = AbortSignal.timeout(Math.min(Number(task.remaining_ms), MAX_TIMER_MS));
  let ran: Ran | undefined;
  const handler = async () => (ran = await handle(deps, parsed.data)).result;
  const aborted = new Promise<ToolOutcome>((resolve) => {
    signal.addEventListener('abort', () => resolve(refused('DEADLINE_EXCEEDED')), { once: true });
  });
  const work = deps.hooks?.runStep?.(parsed.data, handler, signal) ?? handler();
  const result = await Promise.race([work, aborted]);
  if (signal.aborted) return { result: refused('DEADLINE_EXCEEDED') };
  return ran?.action === undefined ? { result } : { result, action: ran.action };
}

/** Records a run that did not succeed, and ends the task unless another run may cure it. */
async function stepFailed(deps: RunnerDeps, lease: Lease, started: Started, code: string): Promise<void> {
  const { row, prior } = started;
  await underTaskLock(deps, 'fail', lease.taskId, async (client, task) => {
    const current = holds(task, lease);
    await audit(deps, client, task, 'runner:step', { taskId: task.id, stepIndex: row.step_index, input: row.input }, current ? code : 'STEP_DISCARDED');
    if (current && (!RETRIABLE.has(code) || prior + 1 >= MAX_STEP_RUNS)) await finish(deps, client, task, 'FAILED', code);
  });
}

/** Commits a successful run. False when nothing more is to be done under this lease. */
async function commitStep(deps: RunnerDeps, lease: Lease, started: Started, { result, action }: Ran): Promise<boolean> {
  const { row } = started;
  const content = result.result.content[0] as { text: string };
  const args = { taskId: lease.taskId, stepIndex: row.step_index, input: row.input };
  let file: Record<string, unknown> | undefined;
  // The locked task read comes first, before any insert that references the task (item 39).
  const outcome = await underTaskLock(deps, 'commit', lease.taskId, async (client, task) => {
    // The audit head too, so that the clock is read after the last wait: task, then head.
    await client.query('SELECT 1 FROM public.tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE', [task.tenant_id]);
    const now = { ...task, ...(await clockOf(client, task.id)) };
    // Cancelled, awaiting approval, reclaimed or lapsed: the result is dropped, and recorded.
    if (!holds(now, lease)) {
      await audit(deps, client, task, 'runner:step', args, 'STEP_DISCARDED');
      return 'STOP';
    }
    // RUNNING -> FAILED: the deadline has passed, so the task ends here, not at a later claim.
    if (BigInt(now.remaining_ms) <= 0n) {
      await finish(deps, client, task, 'FAILED', 'DEADLINE_EXCEEDED', row.step_index);
      return 'STOP';
    }
    if (action !== undefined) {
      const frozen = await action.freeze(client, task);
      if ('refusal' in frozen) return frozen.refusal;
      file = frozen.file;
      // Waiting for the operator: nothing is leased.
      await client.query('UPDATE public.tasks SET locked_by = NULL, lease_expires_at = NULL WHERE id = $1', [task.id]);
    }
    const done = await client.query(
      `UPDATE public.task_steps SET output = $3, finished_at = clock_timestamp()
        WHERE task_id = $1 AND step_index = $2 AND finished_at IS NULL`,
      [task.id, row.step_index, content.text],
    );
    if (done.rowCount !== 1) throw new Error('the step was already committed');
    await audit(deps, client, task, 'runner:step', args, 'OK', result.riskFlags);
    return action === undefined ? 'NEXT' : 'STOP';
  });
  if (outcome !== 'STOP' && outcome !== 'NEXT') {
    await stepFailed(deps, lease, started, outcome);
    return false;
  }
  if (file !== undefined && action !== undefined) {
    try {
      // Only now: a file never exists for a row that was not committed.
      writeInbox(checkInbox(deps.inboxDir), action.approvalId, file);
    } catch (error) {
      deps.logger.error('approval inbox write failed', { code: (error as { code?: unknown }).code });
      // The token is lost and the step is committed, so the task cannot go on.
      await underTaskLock(deps, 'fail', lease.taskId, async (client, task) => {
        if (task.status === 'AWAITING_APPROVAL') await finish(deps, client, task, 'FAILED', 'INBOX_UNAVAILABLE');
      });
    }
  }
  return outcome === 'NEXT';
}

/** Runs steps under one lease until the task ends, waits for approval, or the lease is lost. */
export async function runTask(deps: RunnerDeps, lease: Lease): Promise<void> {
  for (;;) {
    const started = await startStep(deps, lease);
    if (started === undefined) return;
    let ran: Ran;
    try {
      ran = await execute(deps, started);
    } catch (error) {
      deps.logger.warn('step failed', { code: (error as { code?: unknown }).code });
      ran = { result: refused('INTERNAL_ERROR') };
    }
    await deps.hooks?.beforeCommit?.(lease.taskId, started.row.step_index);
    if (ran.result.outcome !== 'OK') {
      await stepFailed(deps, lease, started, ran.result.outcome);
    } else if (!(await commitStep(deps, lease, started, ran))) {
      return;
    }
  }
}

/** One round: lapsed approvals, then at most one task. True when a task was run. */
export async function runOnce(deps: RunnerDeps): Promise<boolean> {
  await expireStale(deps);
  const lease = await claim(deps);
  if (lease === undefined) return false;
  await runTask(deps, lease);
  return true;
}

/** Polls until the signal aborts. A failed round writes nothing partial and is tried again. */
export async function runLoop(deps: RunnerDeps, signal: AbortSignal, pollMs = POLL_MS): Promise<void> {
  const worker = { ...deps, workerId: deps.workerId ?? randomUUID() };
  while (!signal.aborted) {
    let busy = false;
    try {
      busy = await runOnce(worker);
    } catch (error) {
      // The code alone: a database message can quote a row.
      deps.logger.error('runner round failed', { code: (error as { code?: unknown }).code });
    }
    if (!busy && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, pollMs);
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }
}

async function main(logger: Logger): Promise<void> {
  const config = loadConfig(process.env);
  // Fail at start, not at the first proposal.
  if (config.approvalInboxDir === undefined) throw new ConfigError(['APPROVAL_INBOX_DIR is required']);
  checkInbox(config.approvalInboxDir);
  const pools = createPools(config, logger);
  const stop = new AbortController();
  process.on('SIGINT', () => stop.abort());
  process.on('SIGTERM', () => stop.abort());
  logger.info('runner started');
  await runLoop(
    { analytics: pools.analytics, app: pools.app, auditKey: config.auditHmacKey, inboxDir: config.approvalInboxDir, logger },
    stop.signal,
  );
  await pools.end();
  logger.info('runner stopped');
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  const logger = createLogger();
  main(logger).catch((error: unknown) => {
    logger.error('runner start failed', { error });
    process.exitCode = 1;
  });
}
