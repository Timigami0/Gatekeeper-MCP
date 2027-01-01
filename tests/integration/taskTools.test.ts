import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeInbox } from '../../src/tools/inbox.js';
import { TENANT } from './gateway.js';
import { connection, ROOT, sqlstate, withClient } from './helpers.js';
import { admin, forceTaskIdentity, newTenant } from './security.js';
import {
  exportAction,
  failingAudit,
  inboxFile,
  newTask,
  newTicket,
  proposal,
  startGateway,
  statusAction,
  taskArgs,
  waitForBlocked,
  type Gateway,
} from './tasks.js';

let gateway: Gateway;
const scratch: string[] = [];

beforeAll(async () => {
  gateway = await startGateway();
});

afterAll(async () => {
  await gateway?.stop();
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const count = async (table: 'tasks' | 'approvals' | 'task_steps') =>
  (await admin<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;
const statusOf = async (taskId: string) =>
  (await admin<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0]!.status;
const lastAudit = async () =>
  (await admin('SELECT tool_name, outcome FROM audit_events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1', [TENANT]))
    .rows[0];

describe('task_enqueue', () => {
  it('stores the requester, the steps and one audit row, and returns the same task on replay', async () => {
    const agent = await gateway.agent();
    const args = taskArgs();
    const first = await agent.tool('task_enqueue', args);
    expect(first.body).toEqual({ taskId: expect.any(String), status: 'PENDING' });
    const taskId = first.body['taskId'] as string;
    const stored = await admin('SELECT * FROM tasks WHERE id = $1', [taskId]);
    expect(stored.rows[0]).toMatchObject({
      tenant_id: TENANT,
      requested_by_token_id: agent.bearer.id,
      requested_by_actor_id: 'holder',
      max_steps: 3,
      max_tool_units: 5,
      status: 'PENDING',
    });
    expect((await admin('SELECT step_index, step_type FROM task_steps WHERE task_id = $1', [taskId])).rows).toEqual([
      { step_index: 0, step_type: 'RECORD_FINDING' },
    ]);
    expect(await lastAudit()).toEqual({ tool_name: 'task_enqueue', outcome: 'OK' });

    const before = await count('tasks');
    expect((await agent.tool('task_enqueue', args)).body).toEqual(first.body);
    const changed = await agent.tool('task_enqueue', { ...args, title: 'Another' });
    expect(changed).toMatchObject({ isError: true, text: '{"code":"CONFLICT"}' });
    expect(await lastAudit()).toEqual({ tool_name: 'task_enqueue', outcome: 'CONFLICT' });
    expect(await count('tasks')).toBe(before);
    expect((await admin('SELECT title FROM tasks WHERE id = $1', [taskId])).rows[0]).toEqual({ title: args.title });

    // The key is per tenant.
    const other = await gateway.agent(undefined, await newTenant());
    const theirs = await other.tool('task_enqueue', args);
    expect(theirs.isError).toBe(false);
    expect(theirs.body['taskId']).not.toBe(taskId);
  });

  it('gives one task to identical requests that truly overlap', async () => {
    const agent = await gateway.agent();
    const args = taskArgs();
    const before = await count('tasks');
    const holder = new pg.Client(connection('gatekeeper_app'));
    await holder.connect();
    let calls: Promise<{ text: string }>[] = [];
    try {
      // The first insert then waits for the audit head, and the others for its key.
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE', [TENANT]);
      calls = Array.from({ length: 5 }, () => agent.tool('task_enqueue', args));
      await waitForBlocked('gatekeeper_app_rw', 2);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    const texts = (await Promise.all(calls)).map((outcome) => outcome.text);
    expect(new Set(texts).size, texts.join()).toBe(1);
    expect(texts[0]).toContain('taskId');
    expect(await count('tasks')).toBe(before + 1);
  });

  it('refuses out-of-bounds input and creates nothing', async () => {
    const agent = await gateway.agent();
    const before = [await count('tasks'), await count('task_steps')];
    const step = { type: 'RECORD_FINDING', finding: 'x' };
    for (const extra of [
      { maxSteps: 0 },
      { maxSteps: 21 },
      { maxSteps: 1.5 },
      { maxSteps: 1, steps: [step, step] },
      { maxToolUnits: 0 },
      { maxToolUnits: 101 },
      { steps: [] },
      { steps: [{ type: 'RUN_SHELL', command: 'x' }] },
      { steps: [{ ...step, extra: 1 }] },
      { maxBudgetUsd: 1 },
      { title: 'nul\u0000' },
      { idempotencyKey: '' },
    ]) {
      const outcome = await agent.tool('task_enqueue', taskArgs(extra));
      expect(outcome.isError, JSON.stringify(extra)).toBe(true);
    }
    expect([await count('tasks'), await count('task_steps')]).toEqual(before);
  });

  it('mcp02_enqueue_query_requires_read_db_403: write:task alone cannot queue analytics or an export', async () => {
    const query = { type: 'QUERY_ANALYTICS', sql: 'SELECT id FROM orders' };
    const propose = { type: 'PROPOSE_ACTION', ...exportAction(randomUUID()), taskId: undefined };
    const agent = await gateway.agent(['write:task']);
    const before = await count('tasks');
    for (const steps of [[query], [propose]]) {
      expect((await agent.tool('task_enqueue', taskArgs({ steps }))).text).toBe('{"code":"FORBIDDEN"}');
    }
    expect(await count('tasks')).toBe(before);
    expect((await agent.tool('task_enqueue', taskArgs())).isError).toBe(false);
    const reader = await gateway.agent(['write:task', 'read:db']);
    expect((await reader.tool('task_enqueue', taskArgs({ steps: [query, propose] }))).isError).toBe(false);
    const none = await gateway.agent(['read:db', 'read:task']);
    expect((await none.tool('task_enqueue', taskArgs())).text).toBe('{"code":"FORBIDDEN"}');
  });
});

describe('task_get_status', () => {
  it('returns the task, and withholds database-derived results without read:db', async () => {
    const made = await proposal(gateway, { export: [[1, 'PREVIEW-MARKER']] });
    await admin('UPDATE task_steps SET output = $2 WHERE task_id = $1', [made.taskId, { found: 'OUTPUT-MARKER' }]);
    const full = await made.agent.tool('task_get_status', { taskId: made.taskId });
    expect(full.body).toMatchObject({
      taskId: made.taskId,
      status: 'AWAITING_APPROVAL',
      trust: 'untrusted_db_content',
      approvals: [{ approvalId: made.approvalId, status: 'PENDING', resultSummary: { rowCount: 1 } }],
    });
    expect(full.text).toContain('PREVIEW-MARKER');
    expect(full.text).toContain('OUTPUT-MARKER');

    const limited = await gateway.agent(['read:task']);
    const redacted = await limited.tool('task_get_status', { taskId: made.taskId });
    expect(redacted.isError).toBe(false);
    expect(redacted.text).not.toContain('MARKER');
    expect(redacted.body).toMatchObject({
      steps: [{ output: 'REDACTED' }],
      approvals: [{ resultSummary: 'REDACTED' }],
    });

    // Neither the token, its hash, the payload hash nor a token id.
    const { rows } = await admin<{ token_hash: Buffer }>('SELECT token_hash FROM approvals WHERE id = $1', [made.approvalId]);
    for (const secret of [
      made.file.token,
      made.file.payloadHash,
      rows[0]!.token_hash.toString('hex'),
      rows[0]!.token_hash.toString('base64'),
      made.agent.bearer.token,
      made.agent.bearer.id,
    ]) {
      expect(full.text).not.toContain(secret);
    }
  });

  it('mcp10_cross_tenant_not_found, and needs read:task', async () => {
    const taskId = await newTask(await gateway.agent());
    const other = await gateway.agent(undefined, await newTenant());
    for (const id of [taskId, randomUUID()]) {
      expect((await other.tool('task_get_status', { taskId: id })).text).toBe('{"code":"NOT_FOUND"}');
    }
    const writer = await gateway.agent(['write:task', 'read:db']);
    expect((await writer.tool('task_get_status', { taskId })).text).toBe('{"code":"FORBIDDEN"}');
  });
});

describe('task_request_action', () => {
  it('approval_token_random_single_use_0600: returns the id only and writes a private file', async () => {
    const first = await proposal(gateway);
    const second = await proposal(gateway);
    expect(first.response).toEqual({ approvalId: first.approvalId });
    for (const made of [first, second]) {
      expect(Buffer.from(made.file.token, 'base64url')).toHaveLength(32);
      expect(statSync(join(gateway.inboxDir, `${made.approvalId}.json`)).mode & 0o777).toBe(0o600);
      expect(gateway.answers.join('')).not.toContain(made.file.token);
      expect(gateway.logs.join('')).not.toContain(made.file.token);
    }
    expect(first.file.token).not.toBe(second.file.token);
    const { rows } = await admin(
      `SELECT token_hash, status, result_summary,
              extract(epoch FROM expires_at - created_at)::int AS ttl FROM approvals WHERE id = $1`,
      [first.approvalId],
    );
    expect(rows[0]).toMatchObject({ status: 'PENDING', result_summary: null, ttl: 900 });
    expect((rows[0] as { token_hash: Buffer }).token_hash.toString('base64url')).not.toBe(first.file.token);
    expect(await statusOf(first.taskId)).toBe('AWAITING_APPROVAL');
    expect(await lastAudit()).toEqual({ tool_name: 'task_request_action', outcome: 'OK' });
    expect((await first.agent.tool('task_request_action', statusAction(first.taskId, first.ticketId))).text).toBe(
      '{"code":"TASK_NOT_ACCEPTING"}',
    );
  });

  it('accepts a RUNNING task', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    await admin("UPDATE tasks SET status = 'RUNNING' WHERE id = $1", [taskId]);
    expect((await agent.tool('task_request_action', statusAction(taskId, await newTicket()))).isError).toBe(false);
  });

  it.each(['COMPLETED', 'HALTED_BUDGET', 'FAILED', 'CANCELLED', 'EXPIRED', 'REJECTED', 'APPROVED', 'AWAITING_APPROVAL'])(
    'request_action_refuses_terminal_task: %s',
    async (status) => {
      const agent = await gateway.agent();
      const taskId = await newTask(agent);
      await admin('UPDATE tasks SET status = $2 WHERE id = $1', [taskId, status]);
      const before = await count('approvals');
      const outcome = await agent.tool('task_request_action', statusAction(taskId, await newTicket()));
      expect(outcome.text).toBe('{"code":"TASK_NOT_ACCEPTING"}');
      expect(await count('approvals')).toBe(before);
      expect(await statusOf(taskId)).toBe(status);
    },
  );

  it('refuses another tenant, another requester, and missing scopes, creating no approval', async () => {
    const owner = await gateway.agent();
    const taskId = await newTask(owner);
    const ticketId = await newTicket();
    const foreignTenant = await newTenant();
    const before = await count('approvals');
    const files = readdirSync(gateway.inboxDir).length;
    const code = async (scopes: Parameters<Gateway['agent']>[0], action: object, tenantId?: string) =>
      (await (await gateway.agent(scopes, tenantId)).tool('task_request_action', action as Record<string, unknown>)).text;

    expect(await code(undefined, statusAction(taskId, ticketId), foreignTenant)).toBe('{"code":"NOT_FOUND"}');
    const foreign = statusAction(taskId, await newTicket(foreignTenant));
    expect((await owner.tool('task_request_action', foreign)).text).toBe('{"code":"NOT_FOUND"}');
    expect((await owner.tool('task_request_action', statusAction(taskId, 'not-a-uuid'))).text).toBe('{"code":"NOT_FOUND"}');
    expect(await code(undefined, statusAction(taskId, ticketId))).toBe('{"code":"FORBIDDEN"}');
    expect(await code(['read:db', 'read:task'], statusAction(taskId, ticketId))).toBe('{"code":"FORBIDDEN"}');
    for (const bad of [
      { ...statusAction(taskId, ticketId), actionType: 'DELETE' },
      { ...statusAction(taskId, ticketId), targetVersion: 1.5 },
      { ...statusAction(taskId, ticketId), payload: { status: 'CLOSED' } },
      { ...statusAction(taskId, ticketId), payload: exportAction(taskId).payload },
      { ...exportAction(taskId), payload: { columns: ['a'], rows: [[1.5]] } },
      { ...exportAction(taskId), payload: { columns: ['a'], rows: [[1, 2]] } },
      { ...statusAction(taskId, ticketId), payload: undefined },
    ]) {
      expect((await owner.tool('task_request_action', bad)).isError, JSON.stringify(bad)).toBe(true);
    }
    // The requester itself, without write:task: only the scope can refuse it.
    const narrowed = await gateway.agent(['read:db', 'read:task']);
    const theirs = await newTask(owner);
    await forceTaskIdentity('UPDATE tasks SET requested_by_token_id = $2 WHERE id = $1', [theirs, narrowed.bearer.id]);
    expect((await narrowed.tool('task_request_action', statusAction(theirs, ticketId))).text).toBe('{"code":"FORBIDDEN"}');
    expect(await count('approvals')).toBe(before);
    expect(readdirSync(gateway.inboxDir)).toHaveLength(files);
    expect(await statusOf(taskId)).toBe('PENDING');
  });

  it('mcp02_export_csv_requires_read_db_403: no approval without read:db', async () => {
    const agent = await gateway.agent(['write:task']);
    const taskId = await newTask(agent);
    const before = await count('approvals');
    expect((await agent.tool('task_request_action', exportAction(taskId))).text).toBe('{"code":"FORBIDDEN"}');
    expect(await count('approvals')).toBe(before);
  });

  it('mcp08_write_rolls_back_on_audit_failure: enqueue and request', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    const ticketId = await newTicket();
    const before = [await count('tasks'), await count('task_steps'), await count('approvals')];
    const files = readdirSync(gateway.inboxDir).length;
    await failingAudit(async () => {
      expect((await agent.tool('task_enqueue', taskArgs())).text).toBe('{"code":"AUDIT_UNAVAILABLE"}');
      expect((await agent.tool('task_request_action', statusAction(taskId, ticketId))).text).toBe(
        '{"code":"AUDIT_UNAVAILABLE"}',
      );
    });
    expect([await count('tasks'), await count('task_steps'), await count('approvals')]).toEqual(before);
    expect(readdirSync(gateway.inboxDir)).toHaveLength(files);
    expect(await statusOf(taskId)).toBe('PENDING');
  });

  it('refuses when the inbox is unset, shared, a link into the workspace, or missing', async () => {
    const make = () => {
      const dir = mkdtempSync(join(tmpdir(), 'gk-bad-inbox-'));
      scratch.push(dir);
      return dir;
    };
    const shared = make();
    chmodSync(shared, 0o750);
    const holder = make();
    // Private and ours, so that only its place in the workspace can refuse it.
    const inside = mkdtempSync(join(ROOT, 'tests', '.gk-inbox-'));
    scratch.push(inside);
    symlinkSync(inside, join(holder, 'parent'));
    mkdirSync(join(inside, 'inbox'), { mode: 0o700 });
    symlinkSync(gateway.inboxDir, join(holder, 'ours'));
    const before = await count('approvals');
    for (const inboxDir of [undefined, shared, join(holder, 'parent', 'inbox'), join(holder, 'ours'), join(holder, 'missing')]) {
      const agent = await gateway.agent(undefined, TENANT, { inboxDir });
      const taskId = await newTask(agent);
      const outcome = await agent.tool('task_request_action', statusAction(taskId, await newTicket()));
      expect(outcome.text, String(inboxDir)).toBe('{"code":"INBOX_UNAVAILABLE"}');
      expect(await statusOf(taskId)).toBe('PENDING');
    }
    expect(await count('approvals')).toBe(before);
  });

  it('never writes over a file or through a link at the inbox path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gk-inbox-link-'));
    scratch.push(dir);
    const target = join(dir, 'target');
    writeFileSync(target, 'kept');
    symlinkSync(target, join(dir, 'linked.json'));
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'dangling.json'));
    writeFileSync(join(dir, 'present.json'), 'kept');
    for (const name of ['linked', 'dangling', 'present']) expect(() => writeInbox(dir, name, {})).toThrow(/EEXIST|ELOOP/);
    expect(readFileSync(target, 'utf8')).toBe('kept');
    expect(readFileSync(join(dir, 'present.json'), 'utf8')).toBe('kept');
    expect(existsSync(join(dir, 'elsewhere'))).toBe(false);
  });

  it('puts the task back when the inbox file cannot be written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gk-inbox-gone-'));
    scratch.push(dir);
    // The directory passes the first check and is gone when the file is written.
    const agent = await gateway.agent(undefined, TENANT, {
      inboxDir: dir,
      afterTaskLock: async () => rmSync(dir, { recursive: true }),
    });
    const taskId = await newTask(agent);
    const outcome = await agent.tool('task_request_action', statusAction(taskId, await newTicket()));
    expect(outcome.text).toBe('{"code":"INBOX_UNAVAILABLE"}');
    expect(await statusOf(taskId)).toBe('PENDING');
    expect(await lastAudit()).toEqual({ tool_name: 'task_request_action', outcome: 'INBOX_UNAVAILABLE' });
  });
});

describe('request_action_cancel_overlap_serialized', () => {
  it('(i) waits for a cancel that holds the task, then refuses', async () => {
    const agent = await gateway.agent();
    const taskId = await newTask(agent);
    const ticketId = await newTicket();
    const before = await count('approvals');
    const files = readdirSync(gateway.inboxDir).length;
    const cancel = new pg.Client(connection('gatekeeper_app'));
    await cancel.connect();
    let pending: Promise<{ text: string }>;
    try {
      await cancel.query('BEGIN');
      await cancel.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
      await cancel.query("UPDATE tasks SET status = 'CANCELLED' WHERE id = $1", [taskId]);
      pending = agent.tool('task_request_action', statusAction(taskId, ticketId));
      await waitForBlocked('gatekeeper_app_rw', 1);
      await cancel.query('COMMIT');
    } finally {
      await cancel.end();
    }
    expect((await pending).text).toBe('{"code":"TASK_NOT_ACCEPTING"}');
    expect(await count('approvals')).toBe(before);
    expect(readdirSync(gateway.inboxDir)).toHaveLength(files);
    expect(await statusOf(taskId)).toBe('CANCELLED');
  });

  it('(ii) holds the task lock from its first read', async () => {
    let locked = '';
    const agent = await gateway.agent(undefined, TENANT, {
      afterTaskLock: async () => {
        locked = await withClient(connection('gatekeeper_app'), (client) =>
          sqlstate(client.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId])),
        );
      },
    });
    const taskId = await newTask(agent);
    const outcome = await agent.tool('task_request_action', statusAction(taskId, await newTicket()));
    expect(locked).toBe('55P03');
    expect(outcome.isError).toBe(false);
    expect(inboxFile(gateway, outcome.body['approvalId'] as string).token).toBeDefined();
  });
});
