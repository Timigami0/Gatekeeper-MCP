/** Card 3.1: task tools, npm run cancel, the immutable requester, and expired approvals. */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runApprove } from '../../src/cli/approve.js';
import { runCancel, type CancelIo } from '../../src/cli/cancel.js';
import { appPassword, TENANT } from './gateway.js';
import { connection, mustMigrate, ROOT, sqlstate, withClient } from './helpers.js';
import { codeOf, runSource, SECRET, startOperator } from './operator.js';
import { admin, forceTaskIdentity, newTenant, newToken } from './security.js';
import {
  ALL_SCOPES,
  exportAction,
  failingAudit,
  newTask,
  newTicket,
  proposal,
  startGateway,
  stateOf,
  statusAction,
  taskArgs,
  waitForBlocked,
  type Gateway,
} from './tasks.js';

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

const TERMINAL = ['COMPLETED', 'HALTED_BUDGET', 'FAILED', 'CANCELLED', 'EXPIRED', 'REJECTED'];

const statusOf = async (taskId: string) =>
  (await admin<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0]!.status;
const setStatus = (taskId: string, status: string) => admin('UPDATE tasks SET status = $2 WHERE id = $1', [taskId, status]);
const count = async (table: string) => (await admin<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

async function cancel(taskId: string, extra: Partial<CancelIo> = {}): Promise<string> {
  try {
    await runCancel({
      argv: [taskId],
      env: { ...operator.localApproverEnv, ADMIN_APPROVE_SECRET: SECRET },
      stdin: new PassThrough(),
      isTTY: false,
      say: () => {},
      ...extra,
    });
    return 'OK';
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).message;
  }
}

async function approveHere(made: { approvalId: string; file: { token: string } }): Promise<string> {
  try {
    await runApprove({
      argv: [made.approvalId],
      env: { ...operator.localApproverEnv, ADMIN_APPROVE_SECRET: SECRET, APPROVAL_TOKEN: made.file.token },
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

/** A transaction of its own on the task row, as another writer would hold it. */
async function holding<T>(taskId: string, work: (holder: pg.Client) => Promise<T>): Promise<T> {
  const holder = new pg.Client(connection('gatekeeper_app'));
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    return await work(holder);
  } finally {
    await holder.end();
  }
}

const nowait = (taskId: string) =>
  withClient(connection('gatekeeper_app'), (client) =>
    sqlstate(client.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId])),
  );

describe('task tools', () => {
  it('mcp02_wrong_scope_403 for task_enqueue and task_get_status', async () => {
    const agent = await gateway.agent(['read:db']);
    const before = await count('tasks');
    for (const [name, args] of [
      ['task_enqueue', taskArgs()],
      ['task_get_status', { taskId: randomUUID() }],
    ] as const) {
      const outcome = await agent.tool(name, args);
      expect([outcome.status, outcome.body], name).toEqual([403, { code: 'FORBIDDEN' }]);
    }
    expect(await count('tasks')).toBe(before);
  });

  it('mcp02_enqueue_query_requires_read_db_403 creates no task', async () => {
    const agent = await gateway.agent(['write:task', 'read:task']);
    const before = await count('tasks');
    const outcome = await agent.tool('task_enqueue', taskArgs({ steps: [{ type: 'QUERY_ANALYTICS', sql: 'SELECT 1' }] }));
    expect(outcome.status).toBe(403);
    expect(await count('tasks')).toBe(before);
  });

  it('mcp10_cross_tenant_not_found and mcp01_no_token_or_hash_leak for task_get_status', async () => {
    const owner = await gateway.agent();
    const taskId = await newTask(owner);
    const other = await gateway.agent(ALL_SCOPES, await newTenant());
    expect((await other.tool('task_get_status', { taskId })).body).toEqual({ code: 'NOT_FOUND' });

    const made = await proposal(gateway);
    const { text } = await made.agent.tool('task_get_status', { taskId: made.taskId });
    const hashes = await admin<{ a: string; b: string; c: string }>(
      `SELECT encode(t.token_hash, 'hex') AS a, encode(p.token_hash, 'hex') AS b, encode(p.payload_hash, 'hex') AS c
         FROM approvals p, api_tokens t WHERE p.id = $1 AND t.id = $2`,
      [made.approvalId, made.agent.bearer.id],
    );
    const { a, b, c } = hashes.rows[0]!;
    for (const secret of [made.file.token, made.agent.bearer.token, made.agent.bearer.id, a, b, c]) {
      expect(text.includes(secret)).toBe(false);
    }
  });

  it('mcp02_export_summary_redacted_without_read_db', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    expect((await agent.tool('task_request_action', exportAction(taskId, [[1, 'zz-export-cell']]))).isError).toBe(false);
    expect((await agent.tool('task_get_status', { taskId })).text).toContain('zz-export-cell');
    // The same task, read by a token of the tenant without read:db.
    const reader = await gateway.agent(['read:task']);
    const { text } = await reader.tool('task_get_status', { taskId });
    expect(text).toContain('"resultSummary":"REDACTED"');
    expect(text).not.toContain('zz-export-cell');
  });

  it('mcp08_write_rolls_back_on_audit_failure: enqueue, request and cancel', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    const ticketId = await newTicket();
    const before = [await count('tasks'), await count('task_steps'), await count('approvals')];
    await failingAudit(async () => {
      expect((await agent.tool('task_enqueue', taskArgs())).isError).toBe(true);
      expect((await agent.tool('task_request_action', statusAction(taskId, ticketId))).isError).toBe(true);
      expect(await cancel(taskId)).not.toBe('OK');
    });
    expect([await count('tasks'), await count('task_steps'), await count('approvals')]).toEqual(before);
    expect(await statusOf(taskId)).toBe('PENDING');
  });
});

describe('npm run cancel', () => {
  it('cancels an unfinished task as the operator, with one audit row in the chain', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    const result = await runSource('cancel', [taskId], { ...operator.approverEnv, ADMIN_APPROVE_SECRET: SECRET });
    expect(codeOf(result), result.stderr).toBe('OK');
    expect(result.stdout).toBe('');
    expect(await statusOf(taskId)).toBe('CANCELLED');
    const row = await admin("SELECT actor_id, token_id, tool_name, outcome FROM audit_events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1", [TENANT]);
    expect(row.rows[0]).toEqual({ actor_id: 'operator-1', token_id: null, tool_name: 'cancel', outcome: 'OK' });
    expect(await gateway.chain()).toMatchObject({ ok: true });
  });

  it('refuses a wrong or missing secret, a secret in argv, and an unknown task', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    expect(await cancel(taskId, { env: operator.localApproverEnv })).toBe('APPROVAL_SECRET_INVALID');
    expect(await cancel(taskId, { env: { ...operator.localApproverEnv, ADMIN_APPROVE_SECRET: 'wrong' } })).toBe('APPROVAL_SECRET_INVALID');
    expect(await cancel(taskId, { argv: [taskId, SECRET] })).toBe('USAGE_ERROR');
    expect(await statusOf(taskId)).toBe('PENDING');
    expect(await cancel(randomUUID())).toBe('NOT_FOUND');
  });

  it('cancel_refuses_terminal_task', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    for (const status of TERMINAL) {
      await setStatus(taskId, status);
      expect(await cancel(taskId), status).toBe('TASK_TERMINAL');
      expect(await statusOf(taskId)).toBe(status);
    }
  });

  it('cancel_holds_task_lock (i): waits for an uncommitted terminal status, then refuses', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    const pending = await holding(taskId, async (holder) => {
      await holder.query("UPDATE tasks SET status = 'COMPLETED' WHERE id = $1", [taskId]);
      const started = cancel(taskId);
      await Promise.race([started, waitForBlocked('gatekeeper_approver', 1)]);
      await holder.query('COMMIT');
      return { started };
    });
    expect(await pending.started).toBe('TASK_TERMINAL');
    expect(await statusOf(taskId)).toBe('COMPLETED');
  });

  it('cancel_holds_task_lock (ii): the row is locked from its first read', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    let locked = '';
    expect(await cancel(taskId, { afterTaskLock: async () => void (locked = await nowait(taskId)) })).toBe('OK');
    expect(locked).toBe('55P03');
  });

  it('overlapping approve: the approval waits for the cancel and applies nothing', async () => {
    const made = await proposal(gateway);
    let approval: Promise<string> | undefined;
    expect(
      await cancel(made.taskId, {
        afterTaskLock: async () => {
          approval = approveHere(made);
          await waitForBlocked('gatekeeper_approver', 1);
        },
      }),
    ).toBe('OK');
    expect(await approval).toBe('APPROVAL_TASK_NOT_AWAITING');
    expect(await stateOf(made)).toMatchObject({ approval: 'PENDING', consumed: false, task: 'CANCELLED', ticket: 'OPEN' });
  });

  it('overlapping task_request_action: the request waits for the cancel and creates nothing', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    const ticketId = await newTicket();
    const before = await count('approvals');
    let request: ReturnType<typeof agent.tool> | undefined;
    await cancel(taskId, {
      afterTaskLock: async () => {
        request = agent.tool('task_request_action', statusAction(taskId, ticketId));
        await waitForBlocked('gatekeeper_app_rw', 1);
      },
    });
    expect((await request!).body).toEqual({ code: 'TASK_NOT_ACCEPTING' });
    expect(await count('approvals')).toBe(before);
    expect(await statusOf(taskId)).toBe('CANCELLED');
  });
});

describe('the requester and tenant of a task (0003)', () => {
  const columns = ['requested_by_token_id', 'requested_by_actor_id', 'tenant_id'] as const;

  async function changes(): Promise<Record<(typeof columns)[number], unknown>> {
    const other = await newToken(TENANT);
    return { requested_by_token_id: other.id, requested_by_actor_id: 'mallory', tenant_id: await newTenant() };
  }

  it('cannot be changed by any role, replica sessions included; other updates still work', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    const values = await changes();
    const appRole = connection('gatekeeper_app', 'gatekeeper_app_rw', appPassword);
    const before = await admin('SELECT * FROM tasks WHERE id = $1', [taskId]);
    for (const column of columns) {
      const update = `UPDATE tasks SET ${column} = $2 WHERE id = $1`;
      await expect(withClient(appRole, (c) => c.query(update, [taskId, values[column]]))).rejects.toMatchObject({
        code: '42501',
        message: 'the requester and tenant of a task are immutable',
      });
      await expect(admin(update, [taskId, values[column]]), column).rejects.toThrow('immutable');
      await expect(
        withClient(connection('gatekeeper_app'), async (c) => {
          await c.query('SET session_replication_role = replica');
          await c.query(update, [taskId, values[column]]);
        }),
      ).rejects.toThrow('immutable');
    }
    await expect(admin('UPDATE tasks SET requested_by_token_id = NULL WHERE id = $1', [taskId])).rejects.toThrow('immutable');
    expect((await admin('SELECT * FROM tasks WHERE id = $1', [taskId])).rows).toEqual(before.rows);
    await withClient(appRole, (c) => c.query("UPDATE tasks SET status = 'RUNNING', title = title WHERE id = $1", [taskId]));
    expect(await statusOf(taskId)).toBe('RUNNING');
  });

  it('is held again after the rollback file and a second up', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    const attempt = () =>
      sqlstate(admin("UPDATE tasks SET requested_by_actor_id = requested_by_actor_id || 'x' WHERE id = $1", [taskId]));
    expect(await attempt()).toBe('42501');
    const rollback = readFileSync(`${ROOT}db/migrations/0003_task_identity_immutable.rollback.sql`, 'utf8');
    await admin(rollback);
    await admin("DELETE FROM schema_migrations WHERE version = '0003_task_identity_immutable'");
    expect(await attempt()).toBe('ok');
    mustMigrate('up');
    expect(await attempt()).toBe('42501');
  });

  it('approve refuses a task repointed at another actor’s token, with the trigger lifted', async () => {
    const made = await proposal(gateway);
    const { rows } = await admin<{ id: string }>(
      `INSERT INTO api_tokens (tenant_id, actor_id, token_hash, scopes, expires_at)
       VALUES ($1, 'mallory', sha256(gen_random_uuid()::text::bytea), '{write:task,read:db}', now() + interval '1 hour')
       RETURNING id`,
      [TENANT],
    );
    await forceTaskIdentity('UPDATE tasks SET requested_by_token_id = $2 WHERE id = $1', [made.taskId, rows[0]!.id]);
    expect(await approveHere(made)).toBe('APPROVAL_REQUESTER_INVALID');
    expect(await stateOf(made)).toMatchObject({ approval: 'PENDING', task: 'AWAITING_APPROVAL', ticket: 'OPEN' });
  });
});

describe('malformed calls over stdio', () => {
  const envelope = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const meta = { _meta: envelope };
  const line = (fields: Record<string, unknown>) => JSON.stringify({ jsonrpc: '2.0', ...fields });
  const call = (method: string, params: Record<string, unknown> = {}, id: unknown = 1) =>
    line({ id, method, params: { ...params, ...meta } });
  const attack = { name: 'db_list_schema', arguments: { zz_attacker: 1 } };

  const head = async () =>
    (await admin<{ n: string }>('SELECT coalesce(max(seq), 0)::text AS n FROM audit_events WHERE tenant_id = $1', [TENANT]))
      .rows[0]!.n;
  const since = async (seq: string) =>
    (
      await admin<{ tool_name: string; outcome: string; row: string }>(
        'SELECT tool_name, outcome, a::text AS row FROM audit_events a WHERE tenant_id = $1 AND seq > $2 ORDER BY seq',
        [TENANT, seq],
      )
    ).rows;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  function stdio() {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/transports/stdio.ts'], {
      cwd: ROOT,
      env: { PATH: process.env['PATH'] ?? '', ...gateway.env },
      timeout: 60_000,
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.resume();
    // The program closes its input itself when a line is too long.
    child.stdin.on('error', () => undefined);
    const closed = new Promise((resolve) => child.on('close', resolve));
    return { child, closed, output: () => stdout };
  }

  /** What is sent, and the row it must leave: none for the exempt. */
  const cases: [string, string, [string, string] | null][] = [
    // Before any request: the SDK's entry answers or drops these itself.
    ['notification, unpinned', line({ method: 'notifications/cancelled', params: { requestId: 9 } }), null],
    ['legacy initialize', line({ id: 1, method: 'initialize', params: {} }), ['unknown_method', 'MALFORMED_CALL']],
    ['known tool without _meta, unpinned', line({ id: 1, method: 'tools/call', params: attack }), ['unknown_method', 'MALFORMED_CALL']],
    ['unsupported protocol version, unpinned', line({ id: 1, method: 'tools/list', params: { _meta: { ...envelope, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } } }), ['unknown_method', 'MALFORMED_CALL']],
    ['listing', call('tools/list'), null],
    ['discovery', call('server/discover'), null],
    ['refused arguments', call('tools/call', attack), ['db_list_schema', 'INVALID_ARGUMENTS']],
    ['well-formed call', call('tools/call', { name: 'db_list_schema', arguments: {} }), ['db_list_schema', 'OK']],
    ['unknown tool', call('tools/call', { name: 'zz_attacker', arguments: {} }), ['tools/call', 'MALFORMED_CALL']],
    ['unknown resource', call('resources/read', { uri: 'gatekeeper://zz_attacker' }), ['resources/read', 'MALFORMED_CALL']],
    ['string arguments', call('tools/call', { name: 'db_list_schema', arguments: 'zz_attacker' }), ['tools/call', 'MALFORMED_CALL']],
    ['notifications method with an id', call('notifications/zz_attacker'), ['unknown_method', 'MALFORMED_CALL']],
    ['known tool without _meta', line({ id: 1, method: 'tools/call', params: attack }), ['tools/call', 'MALFORMED_CALL']],
    ['_meta without capabilities', line({ id: 1, method: 'tools/call', params: { ...attack, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }), ['tools/call', 'MALFORMED_CALL']],
    ['subscriptions/listen', call('subscriptions/listen', { notifications: {} }), ['unknown_method', 'MALFORMED_CALL']],
    ['events/stream', call('events/stream'), ['unknown_method', 'MALFORMED_CALL']],
    ['listing with a bad cursor', call('tools/list', { cursor: 5 }), ['unknown_method', 'MALFORMED_CALL']],
    ['string params', line({ id: 1, method: 'tools/call', params: 'zz_attacker' }), ['unknown_method', 'MALFORMED_CALL']],
    ['jsonrpc 1.0', JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'tools/list', params: meta }), ['unknown_method', 'MALFORMED_CALL']],
    ['object id', call('tools/list', {}, {}), ['unknown_method', 'MALFORMED_CALL']],
    ['object id on a notification', call('notifications/zz_attacker', {}, {}), ['unknown_method', 'MALFORMED_CALL']],
    ['missing method', line({ id: 1, params: meta }), ['unknown_method', 'MALFORMED_CALL']],
    ['batch', `[${call('tools/list')}]`, ['unknown_method', 'MALFORMED_CALL']],
    ['unparseable line', '{"zz_attacker":', ['unknown_method', 'MALFORMED_CALL']],
    ['empty line', '', ['unknown_method', 'MALFORMED_CALL']],
    ['response nobody asked for', line({ id: 99, result: {} }), ['unknown_method', 'MALFORMED_CALL']],
    ['notification', line({ method: 'notifications/cancelled', params: { requestId: 9, ...meta } }), null],
    // The SDK drops the input and closes: last.
    ['oversized line', `{"zz_attacker":"${'x'.repeat(70 * 1024)}"}`, ['unknown_method', 'MALFORMED_CALL']],
  ];

  it('are each audited once, without the caller strings, and nothing is charged', async () => {
    const start = await head();
    const buckets = await count('rate_buckets');
    const { child, closed, output } = stdio();
    const expected: [string, string][] = [];
    for (const [label, sent, row] of cases) {
      child.stdin.write(`${sent}\n`);
      if (row !== null) expected.push(row);
      for (let n = 0; n < 200 && (await since(start)).length < expected.length; n += 1) await pause(25);
      // Long enough for a second row, or an unwanted one, to show.
      await pause(row === null ? 500 : 100);
      expect((await since(start)).map((r) => [r.tool_name, r.outcome]), label).toEqual(expected);
    }
    await closed;
    expect((await since(start)).map((r) => r.row).join()).not.toContain('zz_attacker');
    expect(await count('rate_buckets')).toBe(buckets);
    for (const written of output().split('\n').filter(Boolean)) expect(JSON.parse(written)).toHaveProperty('jsonrpc', '2.0');
  });

  it('are audited when the input ends at once, including a last line with no newline', async () => {
    const start = await head();
    const { child, closed } = stdio();
    child.stdin.end(`${call('tools/call', { name: 'zz_attacker', arguments: {} })}\n{"zz_attacker":\n{"zz_attacker"`);
    await closed;
    const rows = (await since(start)).map((r) => r.tool_name).sort();
    expect(rows).toEqual(['tools/call', 'unknown_method', 'unknown_method']);
  });
});
