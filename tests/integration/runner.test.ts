/** Cards 3.1 and 3.2: the bounded runner, against real PostgreSQL through the real tools. */
import { spawn } from 'node:child_process';
import { chmodSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Scope } from '../../src/auth/principal.js';
import { runApprove } from '../../src/cli/approve.js';
import { runCancel } from '../../src/cli/cancel.js';
import { createLogger } from '../../src/log/logger.js';
import {
  MAX_STEP_RUNS,
  claim,
  expireStale,
  runLoop,
  runOnce,
  runTask,
  type Lease,
  type RunnerDeps,
  type RunnerHooks,
  type TaskWrite,
} from '../../src/runner/executor.js';
import { refused } from '../../src/tools/result.js';
import { call } from './client.js';
import { TENANT } from './gateway.js';
import { connection, ROOT, sqlstate, withClient } from './helpers.js';
import { codeOf, runCommand, SECRET, startOperator } from './operator.js';
import { admin, forceTaskIdentity, newTenant, newToken } from './security.js';
import { startSocket } from './socket.js';
import { ALL_SCOPES, failingAudit, newTicket, startGateway, taskArgs, waitForBlocked, type Gateway } from './tasks.js';

let gateway: Gateway;
let operator: Awaited<ReturnType<typeof startOperator>>;

beforeAll(async () => {
  gateway = await startGateway();
  operator = await startOperator(gateway.env['AUDIT_HMAC_KEY']!);
});

afterAll(async () => {
  await operator?.stop();
  await gateway?.stop();
});

// The claim takes the oldest movable task, so none is left over from an earlier test.
beforeEach(async () => {
  await admin(
    `UPDATE tasks SET status = 'CANCELLED', locked_by = NULL, lease_expires_at = NULL
      WHERE status IN ('PENDING','RUNNING','AWAITING_APPROVAL','APPROVED')`,
  );
});

const deps = (hooks: RunnerHooks = {}, extra: Partial<RunnerDeps> = {}): RunnerDeps => ({
  analytics: gateway.pools.analytics,
  app: gateway.pools.app,
  auditKey: Buffer.from(gateway.env['AUDIT_HMAC_KEY']!, 'hex'),
  logger: createLogger(() => {}),
  inboxDir: gateway.inboxDir,
  hooks,
  ...extra,
});

const query = (sql = 'SELECT 1 AS one') => ({ type: 'QUERY_ANALYTICS', sql });
const finding = (text = 'noted') => ({ type: 'RECORD_FINDING', finding: text });
const propose = async () => ({
  type: 'PROPOSE_ACTION',
  actionType: 'UPDATE_STATUS',
  targetId: await newTicket(),
  targetVersion: 1,
  payload: { status: 'RESOLVED' },
});

async function enqueue(steps: unknown[], extra: Record<string, unknown> = {}, scopes: Scope[] = ALL_SCOPES) {
  const agent = await gateway.agent(scopes);
  const outcome = await agent.tool('task_enqueue', taskArgs({ steps, maxSteps: 20, maxToolUnits: 20, ...extra }));
  expect(outcome.isError, outcome.text).toBe(false);
  return { agent, taskId: outcome.body['taskId'] as string };
}

const task = async (taskId: string) =>
  (
    await admin<{ status: string; tool_units_used: number; attempt: number; locked_by: string | null }>(
      'SELECT status, tool_units_used, attempt, locked_by FROM tasks WHERE id = $1',
      [taskId],
    )
  ).rows[0]!;
const steps = async (taskId: string) =>
  (
    await admin<{ finished: boolean; output: Record<string, unknown> | null; retry_count: number }>(
      `SELECT finished_at IS NOT NULL AS finished, output, retry_count FROM task_steps WHERE task_id = $1 ORDER BY step_index`,
      [taskId],
    )
  ).rows;
const finished = async (taskId: string) => (await steps(taskId)).map((step) => step.finished);
const approvals = async (taskId: string) =>
  (await admin<{ id: string; status: string }>('SELECT id, status FROM approvals WHERE task_id = $1', [taskId])).rows;
const inbox = () => readdirSync(gateway.inboxDir).sort();
const head = async () =>
  (await admin<{ n: string }>('SELECT coalesce(max(seq), 0)::text AS n FROM audit_events WHERE tenant_id = $1', [TENANT]))
    .rows[0]!.n;
const auditSince = async (seq: string) =>
  (
    await admin<{ actor_id: string; token_id: string | null; tool_name: string; outcome: string }>(
      'SELECT actor_id, token_id, tool_name, outcome FROM audit_events WHERE tenant_id = $1 AND seq > $2 ORDER BY seq',
      [TENANT, seq],
    )
  ).rows;

/** Records which step handlers ran. `act` may replace or surround one. */
function spy(act?: NonNullable<RunnerHooks['runStep']>) {
  const ran: string[] = [];
  const runStep: NonNullable<RunnerHooks['runStep']> = (step, handler, signal) => {
    ran.push(step.type);
    return act === undefined ? handler() : act(step, handler, signal);
  };
  return { ran, runStep };
}

const expireLease = (taskId: string) =>
  admin("UPDATE tasks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1 AND locked_by IS NOT NULL", [taskId]);

/** A crash: the runner stops before the commit, and its lease is left to lapse. */
const crash = async (): Promise<never> => {
  throw new Error('crash');
};
const crashAt = (index: number): RunnerHooks['beforeCommit'] => async (_taskId, stepIndex) => {
  if (stepIndex === index) await crash();
};

const cancel = (taskId: string) =>
  runCancel({
    argv: [taskId],
    env: { ...operator.localApproverEnv, ADMIN_APPROVE_SECRET: SECRET },
    stdin: new PassThrough(),
    isTTY: false,
    say: () => {},
  });

async function approve(taskId: string): Promise<string> {
  const [approval] = await approvals(taskId);
  const file = JSON.parse(readFileSync(join(gateway.inboxDir, `${approval!.id}.json`), 'utf8')) as { token: string };
  try {
    await runApprove({
      argv: [approval!.id],
      env: { ...operator.localApproverEnv, ADMIN_APPROVE_SECRET: SECRET, APPROVAL_TOKEN: file.token },
      stdin: new PassThrough(),
      isTTY: false,
      say: () => {},
      confirm: async () => true,
    });
    return 'OK';
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).message;
  }
}

const runClaim = async (d: RunnerDeps): Promise<Lease> => {
  const lease = await claim(d);
  expect(lease).toBeDefined();
  return lease!;
};

describe('steps and guards', () => {
  it('runs each step through the guarded tool path and completes, with audit rows for the requester', async () => {
    const { agent, taskId } = await enqueue([query("SELECT count(*)::int AS n FROM customers"), finding('seen')]);
    const start = await head();
    expect(await runOnce(deps())).toBe(true);
    expect(await task(taskId)).toMatchObject({ status: 'COMPLETED', tool_units_used: 2, locked_by: null });
    const [first, second] = await steps(taskId);
    expect(first!.output).toMatchObject({ trust: 'untrusted_db_content', rowCount: 1 });
    expect(second!.output).toEqual({ finding: 'seen' });
    const rows = await auditSince(start);
    expect(rows.map((row) => [row.tool_name, row.outcome])).toEqual([
      ['runner:step', 'OK'],
      ['runner:step', 'OK'],
      ['runner:status', 'OK'],
    ]);
    for (const row of rows) expect([row.actor_id, row.token_id]).toEqual(['holder', agent.bearer.id]);
    expect(await gateway.chain()).toMatchObject({ ok: true });
  });

  it('runner_steps_use_guards: a forbidden statement is SQL_GUARD_REJECTED and fails the task', async () => {
    const { taskId } = await enqueue([query('DELETE FROM customers'), finding()]);
    const rows = async () =>
      (await withClient(connection('gatekeeper_analytics'), (c) => c.query('SELECT count(*)::int AS n FROM analytics.customers'))).rows;
    const before = await rows();
    const start = await head();
    const { ran, runStep } = spy();
    await runOnce(deps({ runStep }));
    expect(ran).toEqual(['QUERY_ANALYTICS']);
    expect(await task(taskId)).toMatchObject({ status: 'FAILED' });
    expect(await finished(taskId)).toEqual([false, false]);
    expect((await auditSince(start)).map((row) => row.outcome)).toEqual(['SQL_GUARD_REJECTED', 'SQL_GUARD_REJECTED']);
    expect(await rows()).toEqual(before);
  });

  it('holds stored step input to the enqueue schema', async () => {
    const { taskId } = await enqueue([finding()]);
    await admin(`UPDATE task_steps SET input = '{"finding": "x", "extra": 1}' WHERE task_id = $1`, [taskId]);
    await runOnce(deps());
    expect(await task(taskId)).toMatchObject({ status: 'FAILED' });
    expect(await finished(taskId)).toEqual([false]);
  });

  it('refuses a duplicate (task_id, step_index)', async () => {
    const { taskId } = await enqueue([finding()]);
    expect(
      await sqlstate(admin("INSERT INTO task_steps (task_id, step_index, step_type, input) VALUES ($1, 0, 'RECORD_FINDING', '{}')", [taskId])),
    ).toBe('23505');
  });
});

describe('the requester, checked before each step', () => {
  /** Changes the requester's token once step 0 is committed, before step 1 is checked. */
  async function midTask(change: string, second: unknown) {
    const { agent, taskId } = await enqueue([finding(), second]);
    const files = inbox();
    const start = await head();
    const { ran, runStep } = spy();
    let starts = 0;
    await runOnce(
      deps({
        runStep,
        afterTaskLock: async (write) => {
          if (write === 'start' && ++starts === 2) await admin(`UPDATE api_tokens SET ${change} WHERE id = $1`, [agent.bearer.id]);
        },
      }),
    );
    expect(ran).toEqual(['RECORD_FINDING']);
    expect(await finished(taskId)).toEqual([true, false]);
    expect(await approvals(taskId)).toEqual([]);
    expect(inbox()).toEqual(files);
    expect((await task(taskId)).status).toBe('FAILED');
    const refusals = (await auditSince(start)).filter((row) => row.outcome !== 'OK');
    return { refusals, tokenId: agent.bearer.id };
  }

  it.each([
    ['runner_token_revoked_mid_task', 'revoked_at = now()', 'REQUESTER_INVALID'],
    ['runner_token_expired_mid_task', "expires_at = now() - interval '1 second'", 'REQUESTER_INVALID'],
    ['a scope removed mid task', "scopes = '{read:db,read:task}'", 'SCOPE_MISSING'],
  ])('%s', async (_name, change, outcome) => {
    const action = await propose();
    const { refusals, tokenId } = await midTask(change, action);
    expect(refusals).toEqual([{ actor_id: 'holder', token_id: tokenId, tool_name: 'runner:step', outcome }]);
    expect((await admin('SELECT status, version FROM ops_tickets WHERE id = $1', [action.targetId])).rows).toEqual([
      { status: 'OPEN', version: 1 },
    ]);
  });

  it('runs nothing under another actor’s token, were the task ever repointed at one', async () => {
    const { taskId } = await enqueue([finding()]);
    const { rows } = await admin<{ id: string }>(
      `INSERT INTO api_tokens (tenant_id, actor_id, token_hash, scopes, expires_at)
       VALUES ($1, 'mallory', sha256(gen_random_uuid()::text::bytea), '{write:task}', now() + interval '1 hour')
       RETURNING id`,
      [TENANT],
    );
    await forceTaskIdentity('UPDATE tasks SET requested_by_token_id = $2 WHERE id = $1', [taskId, rows[0]!.id]);
    const { ran, runStep } = spy();
    await runOnce(deps({ runStep }));
    expect([ran, (await task(taskId)).status]).toEqual([[], 'FAILED']);
  });

  it('needs read:db for a query step', async () => {
    const { agent, taskId } = await enqueue([query()]);
    await admin("UPDATE api_tokens SET scopes = '{write:task}' WHERE id = $1", [agent.bearer.id]);
    const { ran, runStep } = spy();
    await runOnce(deps({ runStep }));
    expect([ran, (await task(taskId)).status]).toEqual([[], 'FAILED']);
  });

  it('needs read:db to propose an export', async () => {
    const { agent, taskId } = await enqueue([
      {
        type: 'PROPOSE_ACTION',
        actionType: 'EXPORT_CSV_DRYRUN',
        targetId: 'orders',
        targetVersion: 1,
        payload: { columns: ['id'], rows: [[1]] },
      },
    ]);
    await admin("UPDATE api_tokens SET scopes = '{write:task}' WHERE id = $1", [agent.bearer.id]);
    const files = inbox();
    const start = await head();
    await runOnce(deps());
    expect((await task(taskId)).status).toBe('FAILED');
    expect([await approvals(taskId), inbox()]).toEqual([[], files]);
    expect((await auditSince(start)).map((row) => row.outcome)).toEqual(['SCOPE_MISSING']);
  });

  it('runs nothing for a task with no requester token (stdio): fail closed', async () => {
    const { rows } = await admin<{ id: string }>(
      `INSERT INTO tasks (tenant_id, requested_by_actor_id, idempotency_key, payload_hash, title, description,
         acceptance_criteria, max_steps, max_tool_units, deadline_at)
       VALUES ($1, 'operator', gen_random_uuid()::text, '\\x00', 't', '', '[]', 1, 1, now() + interval '1 hour') RETURNING id`,
      [TENANT],
    );
    await admin(`INSERT INTO task_steps (task_id, step_index, step_type, input) VALUES ($1, 0, 'RECORD_FINDING', '{"finding":"x"}')`, [rows[0]!.id]);
    const { ran, runStep } = spy();
    await runOnce(deps({ runStep }));
    expect([ran, (await task(rows[0]!.id)).status]).toEqual([[], 'FAILED']);
  });
});

describe('bounds', () => {
  it('integer maxToolUnits halts with HALTED_BUDGET', async () => {
    const { taskId } = await enqueue([finding(), finding(), finding()], { maxToolUnits: 2 });
    const { ran, runStep } = spy();
    await runOnce(deps({ runStep }));
    expect(ran).toHaveLength(2);
    expect(await task(taskId)).toMatchObject({ status: 'HALTED_BUDGET', tool_units_used: 2 });
    expect(await finished(taskId)).toEqual([true, true, false]);
  });

  it('a runaway step stops at the budget, retries included', async () => {
    const { taskId } = await enqueue([query()], { maxToolUnits: 2 });
    const { ran, runStep } = spy(async () => refused('QUERY_FAILED'));
    await runOnce(deps({ runStep }));
    expect(ran).toHaveLength(2);
    expect(await task(taskId)).toMatchObject({ status: 'HALTED_BUDGET', tool_units_used: 2 });
  });

  it('runs no step more than three times', async () => {
    const { taskId } = await enqueue([query()]);
    const { ran, runStep } = spy(async () => refused('QUERY_FAILED'));
    await runOnce(deps({ runStep }));
    expect(ran).toHaveLength(MAX_STEP_RUNS);
    expect(MAX_STEP_RUNS).toBe(3);
    expect(await task(taskId)).toMatchObject({ status: 'FAILED', tool_units_used: 3 });
    expect(await steps(taskId)).toMatchObject([{ retry_count: 2, finished: false }]);
  });

  it('counts runs that crashed: the fourth claim fails the task without running it', async () => {
    const { taskId } = await enqueue([finding()]);
    const { ran, runStep } = spy();
    for (let n = 0; n < 3; n += 1) {
      await expect(runOnce(deps({ runStep, beforeCommit: crash }))).rejects.toThrow('crash');
      await expireLease(taskId);
    }
    await runOnce(deps({ runStep }));
    expect(ran).toHaveLength(3);
    expect(await task(taskId)).toMatchObject({ status: 'FAILED', tool_units_used: 3 });
  });

  it('starts nothing past deadline_at', async () => {
    const { taskId } = await enqueue([finding()]);
    await admin("UPDATE tasks SET deadline_at = now() - interval '1 second' WHERE id = $1", [taskId]);
    const { ran, runStep } = spy();
    const start = await head();
    await runOnce(deps({ runStep }));
    expect(ran).toEqual([]);
    // Refused at the start: nothing is charged, and the one row says why.
    expect(await task(taskId)).toMatchObject({ status: 'FAILED', tool_units_used: 0 });
    expect((await auditSince(start)).map((row) => row.outcome)).toEqual(['DEADLINE_EXCEEDED']);
  });

  it('aborts work that passes deadline_at, through an AbortSignal', async () => {
    const { taskId } = await enqueue([finding()]);
    await admin("UPDATE tasks SET deadline_at = clock_timestamp() + interval '700 milliseconds' WHERE id = $1", [taskId]);
    let seen: AbortSignal | undefined;
    const start = await head();
    // The handler never returns: only the signal can end the step.
    await runOnce(deps({ runStep: (_step, _handler, signal) => new Promise(() => void (seen = signal)) }));
    expect(seen?.aborted).toBe(true);
    expect((await task(taskId)).status).toBe('FAILED');
    expect(await finished(taskId)).toEqual([false]);
    expect((await auditSince(start)).map((row) => row.outcome)).toContain('DEADLINE_EXCEEDED');
  });

  it('commits nothing once the deadline has passed', async () => {
    const { taskId } = await enqueue([finding()]);
    await runOnce(
      deps({ beforeCommit: async () => void (await admin("UPDATE tasks SET deadline_at = now() - interval '1 second' WHERE id = $1", [taskId])) }),
    );
    expect(await finished(taskId)).toEqual([false]);
  });
});

describe('a lock wait that outlasts the deadline', () => {
  /** Locks a row and changes nothing, so a waiter gets the row as it first read it. */
  async function locked(sql: string, id: string) {
    const holder = new pg.Client(connection('gatekeeper_app'));
    await holder.connect();
    await holder.query('BEGIN');
    await holder.query(sql, [id]);
    return {
      /** Once `work` waits for the lock, lets the deadline pass and then releases it. */
      async outlast(work: Promise<unknown>) {
        try {
          await waitForBlocked('gatekeeper_app_rw', 1);
          await new Promise((resolve) => setTimeout(resolve, 1_600));
          await holder.query('COMMIT');
        } finally {
          await holder.end();
        }
        await work;
      },
    };
  }
  const TASK = 'SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE';
  const HEAD = 'SELECT 1 FROM tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE';
  const soon = (taskId: string) =>
    admin("UPDATE tasks SET deadline_at = clock_timestamp() + interval '1200 milliseconds' WHERE id = $1", [taskId]);

  it('starts no step', async () => {
    const { taskId } = await enqueue([finding()]);
    const { ran, runStep } = spy();
    const d = deps({ runStep });
    const lease = await runClaim(d);
    await soon(taskId);
    const holder = await locked(TASK, taskId);
    await holder.outlast(runTask(d, lease));
    expect(ran).toEqual([]);
    expect(await task(taskId)).toMatchObject({ status: 'FAILED', tool_units_used: 0, locked_by: null });
  });

  it.each([
    ['the task row', TASK],
    ['the audit head', HEAD],
  ])('commits no step, and ends the task: waiting for %s', async (_name, sql) => {
    const { taskId } = await enqueue([finding()]);
    const start = await head();
    let holder!: Awaited<ReturnType<typeof locked>>;
    let reached!: () => void;
    const atCommit = new Promise<void>((resolve) => (reached = resolve));
    const run = runOnce(
      deps({
        beforeCommit: async () => {
          await soon(taskId);
          holder = await locked(sql, sql === TASK ? taskId : TENANT);
          reached();
        },
      }),
    );
    await atCommit;
    await holder.outlast(run);
    expect(await finished(taskId)).toEqual([false]);
    expect(await task(taskId)).toMatchObject({ status: 'FAILED', locked_by: null });
    expect((await auditSince(start)).map((row) => row.outcome)).toEqual(['DEADLINE_EXCEEDED']);
  });
});

describe('a task that cannot be written', () => {
  it('does not hold up another tenant’s tasks at the claim', async () => {
    const stuck = await enqueue([await propose()]);
    await runOnce(deps());
    expect(await approve(stuck.taskId)).toBe('OK');
    // Another tenant's task, queued after it.
    const other = await gateway.agent(ALL_SCOPES, await newTenant());
    const queued = await other.tool('task_enqueue', taskArgs({ steps: [finding()] }));
    const { rows } = await admin<{ last_seq: string; head_hash: Buffer }>(
      'DELETE FROM tenant_audit_heads WHERE tenant_id = $1 RETURNING last_seq, head_hash',
      [TENANT],
    );
    try {
      expect((await claim(deps()))?.taskId).toBe(queued.body['taskId']);
      // Nothing else is movable, and the broken one is left as it was.
      expect(await claim(deps())).toBeUndefined();
      expect((await task(stuck.taskId)).status).toBe('APPROVED');
    } finally {
      await admin('INSERT INTO tenant_audit_heads (tenant_id, last_seq, head_hash) VALUES ($1, $2, $3)', [
        TENANT,
        rows[0]!.last_seq,
        rows[0]!.head_hash,
      ]);
    }
    await runOnce(deps());
    expect((await task(stuck.taskId)).status).toBe('COMPLETED');
  });
});

describe('a tenant whose tasks can be claimed but never committed', () => {
  it('goes behind the tasks already waiting once a lease lapses, and starves no other tenant', async () => {
    // More than fit between two lapses of one lease: 65 rounds of one poll each exceed 60 s.
    const BROKEN = 65;
    const tenant = await newTenant();
    const agents = [await gateway.agent(ALL_SCOPES, tenant), await gateway.agent(ALL_SCOPES, tenant), await gateway.agent(ALL_SCOPES, tenant)];
    for (let n = 0; n < BROKEN; n += 1) {
      const outcome = await agents[n % agents.length]!.tool('task_enqueue', taskArgs({ steps: [finding()] }));
      expect(outcome.isError, outcome.text).toBe(false);
    }
    const healthy = await enqueue([finding()]);
    await admin('DELETE FROM tenant_audit_heads WHERE tenant_id = $1', [tenant]);

    let failed = 0;
    for (let round = 0; round <= BROKEN && (await task(healthy.taskId)).status !== 'COMPLETED'; round += 1) {
      await runOnce(deps()).catch(() => (failed += 1));
      // Every lease lapses before the next round, the worst case, with no wait for it.
      await admin('UPDATE tasks SET lease_expires_at = clock_timestamp() WHERE tenant_id = $1 AND lease_expires_at > clock_timestamp()', [
        tenant,
      ]);
    }
    expect((await task(healthy.taskId)).status).toBe('COMPLETED');
    // The broken tasks were really claimed and run, and each failed at its commit.
    expect(failed).toBe(BROKEN);
  });
});

describe('leases, crashes and resume', () => {
  it.each([
    ['a lapsed lease nobody has taken', (taskId: string) => expireLease(taskId)],
    ['another holder', (taskId: string) => admin("UPDATE tasks SET locked_by = 'someone-else' WHERE id = $1", [taskId])],
    ['a later attempt', (taskId: string) => admin('UPDATE tasks SET attempt = attempt + 1 WHERE id = $1', [taskId])],
  ])('a worker with a lost lease cannot commit: %s', async (_name, lose) => {
    const { taskId } = await enqueue([await propose()]);
    const files = inbox();
    await runOnce(deps({ beforeCommit: async () => void (await lose(taskId)) }));
    expect(await finished(taskId)).toEqual([false]);
    expect(await approvals(taskId)).toEqual([]);
    expect(inbox()).toEqual(files);
    expect((await task(taskId)).status).toBe('RUNNING');
  });

  it('a stale worker is fenced after another claims, which commits the step once', async () => {
    const { taskId } = await enqueue([await propose()]);
    const files = inbox().length;
    await runOnce(
      deps(
        {
          beforeCommit: async () => {
            await expireLease(taskId);
            await runTask(deps({}, { workerId: 'b' }), await runClaim(deps({}, { workerId: 'b' })));
          },
        },
        { workerId: 'a' },
      ),
    );
    expect(await task(taskId)).toMatchObject({ status: 'AWAITING_APPROVAL', attempt: 2 });
    expect(await approvals(taskId)).toHaveLength(1);
    expect(inbox()).toHaveLength(files + 1);
  });

  it('does not claim a task under a live lease', async () => {
    await enqueue([finding()]);
    await runClaim(deps());
    expect(await claim(deps())).toBeUndefined();
  });

  it('resumes after a mid-step crash without repeating a committed step or a side effect', async () => {
    const { taskId } = await enqueue([finding('first'), await propose()]);
    const files = inbox().length;
    const { ran, runStep } = spy();
    await expect(runOnce(deps({ runStep, beforeCommit: crashAt(1) }))).rejects.toThrow('crash');
    expect(await finished(taskId)).toEqual([true, false]);
    expect(await approvals(taskId)).toEqual([]);
    // Until the lease lapses, nobody else takes it.
    expect(await runOnce(deps({ runStep }))).toBe(false);
    await expireLease(taskId);
    await runOnce(deps({ runStep }));
    expect(ran).toEqual(['RECORD_FINDING', 'PROPOSE_ACTION', 'PROPOSE_ACTION']);
    expect(await finished(taskId)).toEqual([true, true]);
    expect(await approvals(taskId)).toHaveLength(1);
    expect(inbox()).toHaveLength(files + 1);
    expect((await task(taskId)).status).toBe('AWAITING_APPROVAL');
    expect(await runOnce(deps({ runStep }))).toBe(false);
    expect(ran).toHaveLength(3);
  });

  it('a crash inside the commit transaction leaves nothing behind', async () => {
    const { taskId } = await enqueue([await propose()]);
    const files = inbox();
    await expect(
      runOnce(deps({ afterTaskLock: async (write) => void (write === 'commit' && (await crash())) })),
    ).rejects.toThrow('crash');
    expect([await finished(taskId), await approvals(taskId), (await task(taskId)).status]).toEqual([[false], [], 'RUNNING']);
    expect(inbox()).toEqual(files);
  });

  it('rolls the whole write back when its audit row cannot be written (fail closed)', async () => {
    const { taskId } = await enqueue([await propose()]);
    const files = inbox();
    const lease = await runClaim(deps());
    await failingAudit(() => expect(runTask(deps(), lease)).rejects.toThrow('forced audit failure'));
    expect([await finished(taskId), await approvals(taskId), (await task(taskId)).status]).toEqual([[false], [], 'RUNNING']);
    expect(inbox()).toEqual(files);
    // A status write too.
    await admin("UPDATE tasks SET deadline_at = now() - interval '1 second' WHERE id = $1", [taskId]);
    await failingAudit(() => expect(runTask(deps(), lease)).rejects.toThrow('forced audit failure'));
    expect((await task(taskId)).status).toBe('RUNNING');
  });

  it('a cancelled task runs no step and stays CANCELLED', async () => {
    const { taskId } = await enqueue([finding()]);
    await cancel(taskId);
    const { ran, runStep } = spy();
    expect(await runOnce(deps({ runStep }))).toBe(false);
    expect([ran, (await task(taskId)).status]).toEqual([[], 'CANCELLED']);
  });

  it('a task cancelled between steps runs no further step', async () => {
    const { taskId } = await enqueue([finding(), finding()]);
    const { ran, runStep } = spy();
    // Crash before the second commit, then cancel: the resumed worker finds nothing to run.
    await expect(runOnce(deps({ runStep, beforeCommit: crashAt(1) }))).rejects.toThrow('crash');
    await cancel(taskId);
    await expireLease(taskId);
    ran.length = 0;
    expect(await runOnce(deps({ runStep }))).toBe(false);
    expect([ran, (await task(taskId)).status]).toEqual([[], 'CANCELLED']);
  });

  it('cancel_mid_step_stays_cancelled', async () => {
    const { taskId } = await enqueue([await propose()]);
    const files = inbox();
    const { ran, runStep } = spy(async (_step, handler) => {
      const result = await handler();
      await cancel(taskId);
      return result;
    });
    await runOnce(deps({ runStep }));
    expect(ran).toEqual(['PROPOSE_ACTION']);
    expect((await task(taskId)).status).toBe('CANCELLED');
    expect(await steps(taskId)).toMatchObject([{ finished: false, output: null }]);
    expect(await approvals(taskId)).toEqual([]);
    expect(inbox()).toEqual(files);
  });
});

/** A transaction that holds the task row, standing in for cancel or approve. */
async function holding(taskId: string): Promise<{ commit: (status: string) => Promise<void> }> {
  const holder = new pg.Client(connection('gatekeeper_app'));
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
  return {
    async commit(status) {
      await holder.query('UPDATE tasks SET status = $2 WHERE id = $1', [taskId, status]);
      await holder.query('COMMIT');
      await holder.end();
    },
  };
}

const nowait = (taskId: string) =>
  withClient(connection('gatekeeper_app'), (client) =>
    sqlstate(client.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId])),
  );

/** Case (ii): from another connection, while the named write holds its locked read. */
function probe(name: TaskWrite) {
  const seen: string[] = [];
  const afterTaskLock = async (write: TaskWrite, taskId: string) => {
    if (write === name) seen.push(await nowait(taskId));
  };
  return { seen, afterTaskLock };
}

/** Waits until the writer has either finished or is blocked on the held row. */
const blockedOr = (writer: Promise<unknown>) =>
  Promise.race([writer.catch(() => {}), waitForBlocked('gatekeeper_app_rw', 1)]);

describe('overlapping writes', () => {
  it('runner_commit_cancel_overlap_serialized (i): the commit waits for the cancel and writes nothing', async () => {
    const { taskId } = await enqueue([await propose()]);
    const files = inbox();
    let holder!: Awaited<ReturnType<typeof holding>>;
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    const run = runOnce(
      deps({
        beforeCommit: async () => {
          holder = await holding(taskId);
          reached();
        },
      }),
    );
    await paused;
    await blockedOr(run);
    await holder.commit('CANCELLED');
    await run;
    expect([await finished(taskId), await approvals(taskId), (await task(taskId)).status]).toEqual([[false], [], 'CANCELLED']);
    expect(inbox()).toEqual(files);
  });

  it('runner_commit_cancel_overlap_serialized (ii): the commit holds the row from its first read', async () => {
    const { taskId } = await enqueue([await propose()]);
    const { seen, afterTaskLock } = probe('commit');
    await runOnce(deps({ afterTaskLock }));
    expect([seen, (await task(taskId)).status]).toEqual([['55P03'], 'AWAITING_APPROVAL']);
  });

  it('the real cancel command, overlapping a step commit, wins and the step writes nothing', async () => {
    const { taskId } = await enqueue([await propose()]);
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    const run = runOnce(deps({ beforeCommit: async () => (reached(), await gate) }));
    await paused;
    await runCancel({
      argv: [taskId],
      env: { ...operator.localApproverEnv, ADMIN_APPROVE_SECRET: SECRET },
      stdin: new PassThrough(),
      isTTY: false,
      say: () => {},
      afterTaskLock: async () => {
        go();
        await waitForBlocked('gatekeeper_app_rw', 1);
      },
    });
    await run;
    expect([await finished(taskId), await approvals(taskId), (await task(taskId)).status]).toEqual([[false], [], 'CANCELLED']);
  });

  it('claim (i): a task being cancelled is not claimed', async () => {
    const { taskId } = await enqueue([finding()]);
    const holder = await holding(taskId);
    const claimed = claim(deps());
    await blockedOr(claimed);
    await holder.commit('CANCELLED');
    expect(await claimed).toBeUndefined();
    expect((await task(taskId)).status).toBe('CANCELLED');
  });

  it('claim (ii): holds the row between its read and its update', async () => {
    const { taskId } = await enqueue([finding()]);
    const { seen, afterTaskLock } = probe('claim');
    await claim(deps({ afterTaskLock }));
    expect([seen, (await task(taskId)).status]).toEqual([['55P03'], 'RUNNING']);
  });

  async function approvedTask() {
    const { taskId } = await enqueue([await propose()]);
    await runOnce(deps());
    expect(await approve(taskId)).toBe('OK');
    expect((await task(taskId)).status).toBe('APPROVED');
    return taskId;
  }

  it('APPROVED to COMPLETED (i): a task being cancelled is not completed', async () => {
    const taskId = await approvedTask();
    const holder = await holding(taskId);
    const claimed = claim(deps());
    await blockedOr(claimed);
    await holder.commit('CANCELLED');
    await claimed;
    expect((await task(taskId)).status).toBe('CANCELLED');
  });

  it('APPROVED to COMPLETED (ii): holds the row from its read', async () => {
    const taskId = await approvedTask();
    const { seen, afterTaskLock } = probe('claim');
    await claim(deps({ afterTaskLock }));
    expect([seen, (await task(taskId)).status]).toEqual([['55P03'], 'COMPLETED']);
  });

  // The start write is what halts a budget and fails a deadline or a requester.
  it.each([
    ['HALTED_BUDGET', 'UPDATE tasks SET tool_units_used = max_tool_units WHERE id = $1'],
    ['FAILED', "UPDATE tasks SET deadline_at = now() - interval '1 second' WHERE id = $1"],
  ])('%s at a step start: waits for a cancel, and holds the row', async (ending, arrange) => {
    const first = await enqueue([finding()]);
    const lease = await runClaim(deps());
    await admin(arrange, [first.taskId]);
    const holder = await holding(first.taskId);
    const run = runTask(deps(), lease);
    await blockedOr(run);
    await holder.commit('CANCELLED');
    await run;
    expect((await task(first.taskId)).status).toBe('CANCELLED');

    const second = await enqueue([finding()]);
    const next = await runClaim(deps());
    await admin(arrange, [second.taskId]);
    const { seen, afterTaskLock } = probe('start');
    await runTask(deps({ afterTaskLock }), next);
    expect([seen, (await task(second.taskId)).status]).toEqual([['55P03'], ending]);
  });

  it('FAILED after a run: waits for a cancel, and holds the row', async () => {
    const first = await enqueue([query('DELETE FROM customers')]);
    let holder!: Awaited<ReturnType<typeof holding>>;
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    const run = runOnce(deps({ beforeCommit: async () => ((holder = await holding(first.taskId)), reached()) }));
    await paused;
    await blockedOr(run);
    await holder.commit('CANCELLED');
    await run;
    expect((await task(first.taskId)).status).toBe('CANCELLED');

    const second = await enqueue([query('DELETE FROM customers')]);
    const { seen, afterTaskLock } = probe('fail');
    await runOnce(deps({ afterTaskLock }));
    expect([seen, (await task(second.taskId)).status]).toEqual([['55P03'], 'FAILED']);
  });
});

describe('expired approvals', () => {
  async function waiting() {
    const { agent, taskId } = await enqueue([await propose()]);
    await runOnce(deps());
    expect((await task(taskId)).status).toBe('AWAITING_APPROVAL');
    return { agent, taskId };
  }
  const lapse = (taskId: string) =>
    admin("UPDATE approvals SET created_at = now() - interval '1 hour', expires_at = now() - interval '45 minutes' WHERE task_id = $1", [taskId]);

  it('unsticks the task: EXPIRED, audited, reported, and no longer approvable', async () => {
    const { agent, taskId } = await waiting();
    expect(await expireStale(deps())).toBe(0);
    await lapse(taskId);
    const start = await head();
    await runOnce(deps());
    expect((await task(taskId)).status).toBe('EXPIRED');
    expect(await auditSince(start)).toEqual([
      { actor_id: 'holder', token_id: agent.bearer.id, tool_name: 'runner:status', outcome: 'APPROVAL_EXPIRED' },
    ]);
    const status = await agent.tool('task_get_status', { taskId });
    expect(status.body).toMatchObject({ status: 'EXPIRED', approvals: [{ status: 'EXPIRED', expired: true }] });
    expect(await approve(taskId)).toBe('APPROVAL_EXPIRED');
    expect(await expireStale(deps())).toBe(0);
  });

  it('waits for a writer of the task and leaves what it decided', async () => {
    const { taskId } = await waiting();
    await lapse(taskId);
    const holder = await holding(taskId);
    const sweep = expireStale(deps());
    await blockedOr(sweep);
    await holder.commit('APPROVED');
    expect(await sweep).toBe(0);
    expect((await task(taskId)).status).toBe('APPROVED');
  });

  it('leaves a task it cannot audit, and goes on to claim others', async () => {
    const stuck = await waiting();
    await lapse(stuck.taskId);
    await failingAudit(async () => expect(await expireStale(deps())).toBe(0));
    expect((await task(stuck.taskId)).status).toBe('AWAITING_APPROVAL');
  });

  it('holds the row while it decides', async () => {
    const { taskId } = await waiting();
    await lapse(taskId);
    const { seen, afterTaskLock } = probe('expire');
    expect(await expireStale(deps({ afterTaskLock }))).toBe(1);
    expect(seen).toEqual(['55P03']);
  });

  it('fails the task when the inbox file cannot be written, never leaving it to be rerun', async () => {
    const { taskId } = await enqueue([await propose(), finding()]);
    // Open to others from the commit on, which the inbox check refuses.
    try {
      await runOnce(deps({ afterTaskLock: async (write) => void (write === 'commit' && chmodSync(gateway.inboxDir, 0o755)) }));
    } finally {
      chmodSync(gateway.inboxDir, 0o700);
    }
    expect((await task(taskId)).status).toBe('FAILED');
    expect(await finished(taskId)).toEqual([true, false]);
    expect(await approve(taskId).catch(() => 'NO_FILE')).toBe('NO_FILE');
  });
});

describe('the whole path', () => {
  /**
   * The requester is a real api_tokens row that authenticates on a real socket, the runner is its
   * own process, and the operator runs the real npm script.
   */
  it('runner_propose_approve_complete_e2e, with the runner as its own process', async () => {
    const action = await propose();
    const socket = await startSocket(gateway);
    const bearer = await newToken(TENANT, { scopes: ALL_SCOPES });
    let runner: ReturnType<typeof spawn> | undefined;
    try {
      const client = await socket.connect(bearer.token);
      const queued = await call(client, 'task_enqueue', taskArgs({ steps: [query(), action] }));
      expect(queued.isError, queued.text).toBe(false);
      const taskId = queued.body['taskId'] as string;
      const start = await head();

      runner = spawn(process.execPath, ['--import', 'tsx', 'src/runner/executor.ts'], {
        cwd: ROOT,
        env: { PATH: process.env['PATH'] ?? '', ...gateway.env, APPROVAL_INBOX_DIR: gateway.inboxDir },
        timeout: 25_000,
      });
      let stdout = '';
      let stderr = '';
      runner.stdout!.on('data', (chunk) => (stdout += String(chunk)));
      runner.stderr!.on('data', (chunk) => (stderr += String(chunk)));
      const closed = new Promise<number | null>((resolve) => runner!.on('close', resolve));
      const reaches = async (status: string) => {
        for (let n = 0; n < 300; n += 1) {
          if ((await task(taskId)).status === status) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error(`the task did not reach ${status}: ${stderr}`);
      };

      await reaches('AWAITING_APPROVAL');
      // Claimed once, under one lease, which is given up while a human decides.
      expect(await task(taskId)).toMatchObject({ attempt: 1, locked_by: null, tool_units_used: 2 });
      const [approval] = await approvals(taskId);
      const file = JSON.parse(readFileSync(join(gateway.inboxDir, `${approval!.id}.json`), 'utf8')) as {
        token: string;
        payloadHash: string;
      };
      const approved = await runCommand(
        'npm',
        ['run', '--silent', 'approve', '--', approval!.id, '--expected-payload-hash', file.payloadHash],
        { ...operator.approverEnv, ADMIN_APPROVE_SECRET: SECRET, APPROVAL_TOKEN: file.token },
      );
      expect(codeOf(approved), approved.stderr).toBe('OK');
      await reaches('COMPLETED');

      runner.kill('SIGTERM');
      expect(await closed).toBe(0);
      expect(stdout).toBe('');
      expect((await admin('SELECT status, version FROM ops_tickets WHERE id = $1', [action.targetId])).rows).toEqual([
        { status: 'RESOLVED', version: 2 },
      ]);
      expect((await call(client, 'task_get_status', { taskId })).body).toMatchObject({ status: 'COMPLETED' });
      expect((await auditSince(start)).map((row) => [row.tool_name, row.outcome])).toEqual([
        ['runner:step', 'OK'],
        ['runner:step', 'OK'],
        ['approve', 'OK'],
        ['runner:status', 'OK'],
        ['task_get_status', 'OK'],
      ]);
      expect(await gateway.chain()).toMatchObject({ ok: true });
    } finally {
      runner?.kill('SIGTERM');
      await socket.stop();
    }
  });

  it('resumes the steps left after an approval', async () => {
    const { taskId } = await enqueue([await propose(), finding()]);
    await runOnce(deps());
    await approve(taskId);
    await runOnce(deps());
    expect([await finished(taskId), (await task(taskId)).status]).toEqual([[true, true], 'COMPLETED']);
  });

  it('polls until it is stopped', async () => {
    const { taskId } = await enqueue([finding()]);
    const stop = new AbortController();
    const loop = runLoop(deps(), stop.signal, 10);
    for (let n = 0; n < 200 && (await task(taskId)).status !== 'COMPLETED'; n += 1) await new Promise((r) => setTimeout(r, 25));
    stop.abort();
    await loop;
    expect((await task(taskId)).status).toBe('COMPLETED');
  });

  it('does not start without strict configuration or an inbox, and writes nothing to stdout', async () => {
    for (const env of [{ ...gateway.env, NODE_ENV: 'production' }, gateway.env]) {
      const result = await runCommand(process.execPath, ['--import', 'tsx', 'src/runner/executor.ts'], env);
      expect([result.status, result.stdout]).toEqual([1, '']);
    }
  });
});
