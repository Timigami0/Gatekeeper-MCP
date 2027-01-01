import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateToken } from '../../src/auth/principal.js';
import { runApprove, type ApproveIo } from '../../src/cli/approve.js';
import { payloadHash } from '../../src/policy/approval.js';
import { canonicalJson, TOOLS } from '../../src/policy/manifest.js';
import { TENANT } from './gateway.js';
import { connection, ROOT, sqlstate, withClient } from './helpers.js';
import { codeOf, runCommand, runSource, SECRET, startOperator, type CliResult } from './operator.js';
import { admin, newTenant, forceTaskIdentity } from './security.js';
import {
  failingAudit,
  proposal,
  startGateway,
  stateOf,
  UNTOUCHED,
  waitForBlocked,
  type Gateway,
} from './tasks.js';

let gateway: Gateway;
let operator: Awaited<ReturnType<typeof startOperator>>;
/** Everything any CLI or callback printed, except the one line that shows a new token. */
const printed: string[] = [];
const secrets: string[] = [SECRET];

beforeAll(async () => {
  gateway = await startGateway();
  operator = await startOperator(gateway.env['AUDIT_HMAC_KEY']!);
});

afterAll(async () => {
  await operator?.stop();
  await gateway?.stop();
});

type Proposal = Awaited<ReturnType<typeof proposal>>;

async function propose(options: Parameters<typeof proposal>[1] = {}) {
  const made = await proposal(gateway, options);
  const { rows } = await admin<{ token_hash: Buffer }>('SELECT token_hash FROM approvals WHERE id = $1', [made.approvalId]);
  secrets.push(
    made.file.token,
    made.file.payloadHash,
    made.agent.bearer.token,
    rows[0]!.token_hash.toString('hex'),
    rows[0]!.token_hash.toString('base64'),
  );
  return made;
}

const inputs = (made: Proposal, extra: Record<string, string> = {}) => ({
  ADMIN_APPROVE_SECRET: SECRET,
  APPROVAL_TOKEN: made.file.token,
  ...extra,
});

/** npm run approve as a subprocess, under NODE_ENV=test with stdin not a TTY. */
async function approve(
  made: Proposal,
  { env = inputs(made), args, input = '' }: { env?: Record<string, string>; args?: string[]; input?: string } = {},
): Promise<CliResult> {
  const result = await runSource(
    'approve',
    args ?? [made.approvalId, '--expected-payload-hash', made.file.payloadHash],
    { ...operator.approverEnv, ...env },
    input,
  );
  printed.push(result.stdout, result.stderr);
  expect(result.stdout).toBe('');
  return result;
}
const approveCode = async (made: Proposal, options?: Parameters<typeof approve>[1]) => codeOf(await approve(made, options));

/** The same command in process, for the function seams. */
async function approveHere(made: Proposal, io: Partial<ApproveIo> = {}): Promise<{ code: string; output: string }> {
  const lines: string[] = [];
  let code = 'OK';
  try {
    await runApprove({
      argv: [made.approvalId],
      env: { ...operator.localApproverEnv, ...inputs(made) },
      stdin: new PassThrough(),
      isTTY: false,
      say: (line) => void lines.push(line),
      confirm: async () => true,
      ...io,
    });
  } catch (error) {
    const { code: refused } = error as { code?: unknown };
    code = typeof refused === 'string' ? refused : (error as Error).message;
  }
  printed.push(...lines);
  return { code, output: lines.join('\n') };
}

const expectUntouched = async (made: Proposal, changes: Record<string, unknown> = {}) =>
  expect(await stateOf(made)).toEqual({ ...UNTOUCHED, ...changes });
const APPLIED = {
  approval: 'APPROVED',
  consumed: true,
  approved_by: 'operator-1',
  task: 'APPROVED',
  ticket: 'RESOLVED',
  version: 2,
};
const approveRows = async () =>
  (await admin<{ n: number }>("SELECT count(*)::int AS n FROM audit_events WHERE tool_name = 'approve'")).rows[0]!.n;

/** The hash a consistent rewrite of the payload would have. */
async function rewrite(made: Proposal, payload: unknown, parts: { payload?: boolean; hash?: boolean }) {
  const hash = payloadHash({
    actionType: 'UPDATE_STATUS',
    targetId: made.ticketId,
    targetVersion: 1,
    taskId: made.taskId,
    tenantId: TENANT,
    payload,
  });
  if (parts.payload) await admin('UPDATE approvals SET frozen_payload_json = $2 WHERE id = $1', [made.approvalId, payload]);
  if (parts.hash) await admin('UPDATE approvals SET payload_hash = $2 WHERE id = $1', [made.approvalId, hash]);
}

describe('npm run approve applies', () => {
  it('a status change once, with approved_by and an audit row', async () => {
    const made = await propose();
    const rows = await approveRows();
    const result = await approve(made);
    expect(codeOf(result), result.stderr).toBe('OK');
    for (const shown of [made.ticketId, made.taskId, TENANT, '"holder"', '{"status":"RESOLVED"}']) {
      expect(result.stderr).toContain(shown);
    }
    expect(await stateOf(made)).toEqual(APPLIED);
    expect(await approveRows()).toBe(rows + 1);
    const audit = await admin("SELECT actor_id, token_id, outcome FROM audit_events WHERE tool_name = 'approve' ORDER BY seq DESC LIMIT 1");
    expect(audit.rows[0]).toEqual({ actor_id: 'operator-1', token_id: null, outcome: 'OK' });
    expect(await gateway.chain()).toMatchObject({ ok: true });

    expect(await approveCode(made)).toBe('APPROVAL_ALREADY_CONSUMED');
    expect(await stateOf(made)).toEqual(APPLIED);
    expect(await approveRows()).toBe(rows + 1);
  });

  it('an export dry run: summary and five preview rows, no file and no ticket change', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => [i, i === 0 ? 'say "hi", twice' : `memo ${i}`]);
    const made = await propose({ export: rows });
    const files = readdirSync(gateway.inboxDir).sort();
    const result = await approve(made);
    expect(codeOf(result), result.stderr).toBe('OK');
    const stored = await admin<{ result_summary: Record<string, unknown> }>('SELECT result_summary FROM approvals WHERE id = $1', [made.approvalId]);
    const csv = ['id,memo', '0,"say ""hi"", twice"', ...rows.slice(1).map(([id, memo]) => `${id},${memo}`), ''].join('\r\n');
    expect(stored.rows[0]!.result_summary).toEqual({
      rowCount: 7,
      byteSize: Buffer.byteLength(csv),
      sha256: (await import('node:crypto')).createHash('sha256').update(csv).digest('hex'),
      previewRows: rows.slice(0, 5),
    });
    expect(readdirSync(gateway.inboxDir).sort()).toEqual(files);
    expect(await stateOf(made)).toEqual({ ...APPLIED, ticket: 'OPEN', version: 1 });
  });

  it('through npm run, with the database payload and not the edited inbox file', async () => {
    const made = await propose();
    const path = join(gateway.inboxDir, `${made.approvalId}.json`);
    writeFileSync(path, readFileSync(path, 'utf8').replace('"RESOLVED"', '"ESCALATED"'));
    const result = await runCommand(
      'npm',
      ['run', '--silent', 'approve', '--', made.approvalId, '--expected-payload-hash', made.file.payloadHash],
      { ...operator.approverEnv, ...inputs(made) },
    );
    expect(codeOf(result), result.stderr).toBe('OK');
    expect(await stateOf(made)).toEqual(APPLIED);
  });
});

describe('approval refusals change nothing', () => {
  it('mcp07_approve_wrong_secret_refused: wrong, missing, or passed as an argument', async () => {
    const made = await propose();
    const good = ['--expected-payload-hash', made.file.payloadHash];
    expect(await approveCode(made, { env: inputs(made, { ADMIN_APPROVE_SECRET: `${SECRET}x` }) })).toBe('APPROVAL_SECRET_INVALID');
    expect(await approveCode(made, { env: { APPROVAL_TOKEN: made.file.token } })).toBe('APPROVAL_SECRET_INVALID');
    // With the right secret in the environment too, so that only the argument can refuse.
    for (const extra of [['--secret', SECRET], [`--secret=${SECRET}`], [`--admin-approve-secret=${SECRET}`], [SECRET]]) {
      const result = await approve(made, { args: [made.approvalId, ...good, ...extra] });
      expect(codeOf(result), extra.join(' ').replace(SECRET, '')).toBe('APPROVAL_SECRET_INVALID');
      expect(result.stderr).not.toContain(SECRET);
    }
    expect(await approveCode(made, { env: { APPROVAL_TOKEN: made.file.token }, args: [made.approvalId, SECRET, ...good] })).toBe(
      'APPROVAL_SECRET_INVALID',
    );
    expect(await approveCode(made, { args: [made.approvalId, ...good, '--force'] })).toBe('USAGE_ERROR');
    await expectUntouched(made);
  });

  it('approve_negative_inputs_refused: token and unknown id', async () => {
    const made = await propose();
    const other = await propose();
    for (const token of [randomBytes(32).toString('base64url'), other.file.token, '']) {
      expect(await approveCode(made, { env: inputs(made, { APPROVAL_TOKEN: token }) })).toBe('APPROVAL_TOKEN_INVALID');
    }
    for (const id of [randomUUID(), 'not-a-uuid']) {
      expect(await approveCode(made, { args: [id] })).toBe('APPROVAL_TOKEN_INVALID');
    }
    await expectUntouched(made);
  });

  it('APPROVAL_EXPIRED', async () => {
    const made = await propose();
    await admin(
      "UPDATE approvals SET created_at = now() - interval '20 minutes', expires_at = now() - interval '5 minutes' WHERE id = $1",
      [made.approvalId],
    );
    expect(await approveCode(made)).toBe('APPROVAL_EXPIRED');
    await expectUntouched(made);
  });

  it.each(['CANCELLED', 'FAILED', 'COMPLETED'])('approve_requires_awaiting_approval: %s', async (status) => {
    const made = await propose();
    await admin('UPDATE tasks SET status = $2 WHERE id = $1', [made.taskId, status]);
    expect(await approveCode(made)).toBe('APPROVAL_TASK_NOT_AWAITING');
    await expectUntouched(made, { task: status });
  });

  it('approve_foreign_tenant_ticket_refused', async () => {
    const made = await propose();
    const other = await newTenant();
    await admin('UPDATE ops_tickets SET tenant_id = $2 WHERE id = $1', [made.ticketId, other]);
    expect(await approveCode(made)).toBe('APPROVAL_TENANT_MISMATCH');
    await expectUntouched(made);
  });

  it('approve_stale_target_version_refused', async () => {
    const made = await propose();
    await admin('UPDATE ops_tickets SET version = 2 WHERE id = $1', [made.ticketId]);
    expect(await approveCode(made)).toBe('APPROVAL_TARGET_VERSION_STALE');
    await expectUntouched(made, { version: 2 });
  });

  it('approve_requester_revoked_refused, after a real token:revoke', async () => {
    const made = await propose();
    const revoked = await runSource('tokenRevoke', ['--token-id', made.agent.bearer.id], operator.tokenEnv);
    printed.push(revoked.stderr);
    expect(codeOf(revoked), revoked.stderr).toBe('OK');
    expect(await approveCode(made)).toBe('APPROVAL_REQUESTER_INVALID');
    await expectUntouched(made);
  });

  it('approve_requester_expired_refused', async () => {
    const made = await propose();
    await admin("UPDATE api_tokens SET expires_at = now() - interval '1 second' WHERE id = $1", [made.agent.bearer.id]);
    expect(await approveCode(made)).toBe('APPROVAL_REQUESTER_INVALID');
    await expectUntouched(made);
  });

  it('APPROVAL_REQUESTER_INVALID for a task with no requester token (stdio)', async () => {
    const made = await propose();
    await forceTaskIdentity('UPDATE tasks SET requested_by_token_id = NULL WHERE id = $1', [made.taskId]);
    expect(await approveCode(made)).toBe('APPROVAL_REQUESTER_INVALID');
    await expectUntouched(made);
  });

  it('APPROVAL_SCOPE_MISSING: write:task, and read:db for an export', async () => {
    const status = await propose();
    await admin("UPDATE api_tokens SET scopes = '{read:db}' WHERE id = $1", [status.agent.bearer.id]);
    expect(await approveCode(status)).toBe('APPROVAL_SCOPE_MISSING');
    await expectUntouched(status);
    const exported = await propose({ export: [[1, 'a']] });
    await admin("UPDATE api_tokens SET scopes = '{write:task}' WHERE id = $1", [exported.agent.bearer.id]);
    expect(await approveCode(exported)).toBe('APPROVAL_SCOPE_MISSING');
    await expectUntouched(exported);
    // A status change does not need read:db.
    const writer = await propose();
    await admin("UPDATE api_tokens SET scopes = '{write:task}' WHERE id = $1", [writer.agent.bearer.id]);
    expect(await approveCode(writer)).toBe('OK');
  });

  it('approve_payload_hash_mismatch_refused before anything is shown', async () => {
    const made = await propose();
    let asked = 0;
    const wrong = await approve(made, { args: [made.approvalId, '--expected-payload-hash', 'ab'.repeat(32)] });
    expect(codeOf(wrong)).toBe('APPROVAL_PAYLOAD_HASH_MISMATCH');
    await rewrite(made, { status: 'ESCALATED' }, { payload: true });
    const altered = await approve(made);
    expect(codeOf(altered)).toBe('APPROVAL_PAYLOAD_HASH_MISMATCH');
    expect(wrong.stderr + altered.stderr).not.toContain('Proposed action');
    const here = await approveHere(made, { confirm: async () => ((asked += 1), true) });
    expect([here.code, here.output, asked]).toEqual(['APPROVAL_PAYLOAD_HASH_MISMATCH', '', 0]);
    await expectUntouched(made);
  });

  it.each([
    ['approve_post_confirmation_tamper_refused: payload only', { payload: true }],
    ['approve_post_confirmation_tamper_refused: payload_hash only', { hash: true }],
    ['approve_confirmed_hash_mismatch_refused: payload and hash', { payload: true, hash: true }],
  ])('%s', async (_name, parts) => {
    const made = await propose();
    const result = await approveHere(made, {
      confirm: async () => (await rewrite(made, { status: 'ESCALATED' }, parts), true),
    });
    expect(result.output).toContain('"RESOLVED"');
    expect(result.code).toBe('APPROVAL_PAYLOAD_HASH_MISMATCH');
    await expectUntouched(made);
  });

  it('refuses a requester or a result summary that changed after the request', async () => {
    const renamed = await propose();
    const result = await approveHere(renamed, {
      confirm: async () => (
        await forceTaskIdentity("UPDATE tasks SET requested_by_actor_id = 'someone-else' WHERE id = $1", [renamed.taskId]), true
      ),
    });
    expect(result.code).toBe('APPROVAL_REQUESTER_INVALID');
    await expectUntouched(renamed);

    const forged = await propose({ export: [[1, 'a']] });
    await admin(`UPDATE approvals SET result_summary = jsonb_set(result_summary, '{rowCount}', '99') WHERE id = $1`, [forged.approvalId]);
    expect(await approveCode(forged)).toBe('APPROVAL_PAYLOAD_HASH_MISMATCH');
    await expectUntouched(forged);
  });

  it('mcp08_write_rolls_back_on_audit_failure: approve', async () => {
    const made = await propose();
    await failingAudit(async () => expect(await approveCode(made)).toBe('INTERNAL_ERROR'));
    await expectUntouched(made);
    expect(await approveCode(made)).toBe('OK');
  });
});

describe('confirmation', () => {
  const prompt = (input: string) => {
    const stdin = new PassThrough();
    stdin.end(input);
    return { stdin, isTTY: true, confirm: undefined } as unknown as Partial<ApproveIo>;
  };

  it('approve_without_confirmation_applies_nothing', async () => {
    const made = await propose();
    expect((await approveHere(made, { confirm: async () => false })).code).toBe('NOT_CONFIRMED');
    for (const input of ['\n', '', 'y\n', 'no\n']) {
      expect((await approveHere(made, prompt(input))).code, JSON.stringify(input)).toBe('NOT_CONFIRMED');
    }
    // No TTY and no flag: an affirmative answer on a pipe counts for nothing.
    expect(await approveCode(made, { args: [made.approvalId], input: 'yes\n' })).toBe('NOT_CONFIRMED');
    await expectUntouched(made);
    // The positive control, with the same answer.
    expect((await approveHere(made, prompt('yes\n'))).code).toBe('OK');
    expect(await stateOf(made)).toEqual(APPLIED);
  });

  it('approve_expected_hash_flag_test_only: refused before any database read', async () => {
    const made = await propose();
    const args = [made.approvalId, '--expected-payload-hash', made.file.payloadHash];
    // No database answers at this address, so a read would fail with another code.
    const nowhere = { APPROVER_DATABASE_URL: 'postgres://gatekeeper_approver:x@127.0.0.1:1/gatekeeper_app' };
    for (const NODE_ENV of ['development', 'production', '']) {
      expect(await approveCode(made, { env: inputs(made, { ...nowhere, NODE_ENV }), args })).toBe('EXPECTED_HASH_NOT_ALLOWED');
    }
    const tty = await approveHere(made, {
      argv: args,
      env: { ...operator.localApproverEnv, ...inputs(made), ...nowhere, NODE_ENV: 'test' },
      isTTY: true,
    });
    expect(tty.code).toBe('EXPECTED_HASH_NOT_ALLOWED');
    await expectUntouched(made);
  });

  it('approve_prints_escaped_payload', async () => {
    // Bidi override, zero-width space, ANSI escape, DEL and a C1 control.
    const hostile = [0x202e, 0x200b, 0x1b, 0x7f, 0x9b].map((n) => String.fromCharCode(n));
    const made = await propose({ export: [[1, `a${hostile.join('b')}[2J`]] });
    const result = await approve(made);
    expect(codeOf(result), result.stderr).toBe('OK');
    for (const raw of hostile) expect(result.stderr).not.toContain(raw);
    for (const escaped of ['\\u202e', '\\u200b', '\\u001b', '\\u007f', '\\u009b']) expect(result.stderr).toContain(escaped);
  });

  it('refuses weak or missing approver configuration outside development', async () => {
    const made = await propose();
    const broken: Record<string, string>[] = [
      { NODE_ENV: '', APPROVER_DATABASE_URL: 'postgres://a:b@localhost/x' },
      { ADMIN_APPROVE_SECRET_HASH: '' },
      { APPROVER_OPERATOR_ID: '' },
    ];
    // Without the test-only flag, which is refused first outside NODE_ENV=test.
    for (const env of broken) {
      expect(await approveCode(made, { env: inputs(made, env), args: [made.approvalId] })).toBe('CONFIG_INVALID');
    }
    await expectUntouched(made);
  });
});

describe('overlap on real transactions', () => {
  const holdTask = async (taskId: string, work: (holder: pg.Client) => Promise<void>) => {
    const holder = new pg.Client(connection('gatekeeper_app'));
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
      await work(holder);
    } finally {
      await holder.end();
    }
  };

  it('ADV-AUTH-08: of two concurrent approvals exactly one applies', async () => {
    const made = await propose();
    const rows = await approveRows();
    let both: Promise<CliResult>[] = [];
    await holdTask(made.taskId, async (holder) => {
      both = [approve(made), approve(made)];
      // Both have passed the prompt and wait inside their own transaction.
      await waitForBlocked('gatekeeper_approver', 2);
      await holder.query('ROLLBACK');
    });
    const codes = (await Promise.all(both)).map(codeOf).sort();
    expect(codes).toEqual(['APPROVAL_ALREADY_CONSUMED', 'OK']);
    expect(await stateOf(made)).toEqual(APPLIED);
    expect(await approveRows()).toBe(rows + 1);
  });

  it('approve_cancel_overlap_serialized (i): waits for the cancel, then refuses', async () => {
    const made = await propose();
    let pending: Promise<{ code: string }>;
    await holdTask(made.taskId, async (holder) => {
      await holder.query("UPDATE tasks SET status = 'CANCELLED' WHERE id = $1", [made.taskId]);
      pending = approveHere(made);
      await waitForBlocked('gatekeeper_approver', 1);
      await holder.query('COMMIT');
    });
    expect((await pending!).code).toBe('APPROVAL_TASK_NOT_AWAITING');
    await expectUntouched(made, { task: 'CANCELLED' });
  });

  it('approve_cancel_overlap_serialized (ii): holds the task lock from its first read', async () => {
    const made = await propose();
    let locked = '';
    const result = await approveHere(made, {
      afterTaskLock: async () => {
        locked = await withClient(connection('gatekeeper_app'), (client) =>
          sqlstate(client.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [made.taskId])),
        );
      },
    });
    expect([locked, result.code]).toEqual(['55P03', 'OK']);
  });
});

describe('token CLIs', () => {
  const create = (tenant: string, extra: string[] = []) =>
    runSource('tokenCreate', ['--tenant', tenant, '--actor', 'agent-7', '--scopes', 'read:db,write:task', '--expires-in-hours', '2', ...extra], operator.tokenEnv);
  const auditOf = async (tenantId: string) =>
    (await admin('SELECT tool_name, actor_id, outcome FROM audit_events WHERE tenant_id = $1 ORDER BY seq', [tenantId])).rows;

  it('token:create and token:revoke work, are audited, and the chain verifies', async () => {
    const tenantId = await newTenant();
    const made = await create(tenantId);
    expect(codeOf(made), made.stderr).toBe('OK');
    expect(made.stdout).toBe('');
    const tokens = [...made.stderr.matchAll(/token \(shown once\): (\S+)/g)].map((match) => match[1]!);
    expect(tokens).toHaveLength(1);
    const [token] = tokens as [string];
    expect(made.stderr.split(token)).toHaveLength(2);
    const tokenId = /tokenId: (\S+)/.exec(made.stderr)![1]!;
    const principal = await authenticateToken(gateway.pools.app, token);
    expect(principal).toMatchObject({ tenantId, actorId: 'agent-7', tokenId });
    expect([...principal!.scopes]).toEqual(['read:db', 'write:task']);
    const stored = await admin<{ row: string; hours: number }>(
      'SELECT t::text AS row, extract(epoch FROM expires_at - created_at)::int / 3600 AS hours FROM api_tokens t WHERE id = $1',
      [tokenId],
    );
    expect(stored.rows[0]!.row).not.toContain(token);
    expect(stored.rows[0]!.hours).toBe(2);

    const revoked = await runSource('tokenRevoke', ['--token-id', tokenId], operator.tokenEnv);
    expect(codeOf(revoked), revoked.stderr).toBe('OK');
    expect(await authenticateToken(gateway.pools.app, token)).toBeUndefined();
    expect(codeOf(await runSource('tokenRevoke', ['--token-id', tokenId], operator.tokenEnv))).toBe('NOT_FOUND');
    expect(await auditOf(tenantId)).toEqual([
      { tool_name: 'token:create', actor_id: 'token-operator', outcome: 'OK' },
      { tool_name: 'token:revoke', actor_id: 'token-operator', outcome: 'OK' },
    ]);
    expect(await gateway.chain(tenantId)).toEqual({ ok: true, length: 2 });
    const rows = await admin<{ row: string }>('SELECT a::text AS row FROM audit_events a WHERE tenant_id = $1', [tenantId]);
    expect(rows.rows.map((r) => r.row).join()).not.toContain(token);
  });

  it('create nothing on bad input, an unknown tenant, or a failed audit', async () => {
    const tenantId = await newTenant();
    const count = async () => (await admin('SELECT 1 FROM api_tokens WHERE tenant_id = $1', [tenantId])).rowCount;
    expect(codeOf(await create(tenantId, ['--scopes', 'admin']))).toBe('USAGE_ERROR');
    expect(codeOf(await create(tenantId, ['--expires-in-hours', '0']))).toBe('USAGE_ERROR');
    expect(codeOf(await create(tenantId, ['--expires-in-hours', '8761']))).toBe('USAGE_ERROR');
    expect(codeOf(await create(randomUUID()))).toBe('TENANT_NOT_FOUND');
    await failingAudit(async () => {
      const failed = await create(tenantId);
      expect(codeOf(failed)).toBe('INTERNAL_ERROR');
      expect(failed.stderr).not.toContain('token (shown once)');
    });
    expect(await count()).toBe(0);
  });
});

describe('separation and leaks', () => {
  it('approve_not_exposed_on_mcp: no approve tool, and the server never loads operator code', async () => {
    const agent = await gateway.agent();
    const names = (await agent.client.listTools()).tools.map((tool) => tool.name).sort();
    expect(names).toEqual(Object.keys(TOOLS).sort());
    expect(names.filter((name) => /approv|token/i.test(name))).toEqual([]);

    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, path] of readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*'(\.[^']+)\.js'/g)) {
        walk(join(file, '..', `${path}.ts`));
      }
    };
    for (const entry of ['src/server.ts', 'src/transports/http.ts', 'src/transports/stdio.ts', 'src/boot.ts']) walk(join(ROOT, entry));
    expect([...seen].some((file) => file.endsWith('taskRequestAction.ts'))).toBe(true);
    expect([...seen].filter((file) => /approverEnv|\/cli\//.test(file))).toEqual([]);
  });

  it('prints no token, token hash, payload hash or secret, and audits none', async () => {
    const rows = await admin<{ row: string }>('SELECT a::text AS row FROM audit_events a');
    const everything = [...printed, ...gateway.answers, ...gateway.logs, rows.rows.map((r) => r.row).join(), canonicalJson(rows.rows)].join('\n');
    expect(printed.length).toBeGreaterThan(20);
    expect(secrets.length).toBeGreaterThan(20);
    for (const secret of secrets) expect(everything.includes(secret)).toBe(false);
  });
});
