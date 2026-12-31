/**
 * npm run approve -- <approvalId> [--expected-payload-hash <hex>]
 *
 * The only approval path, as gatekeeper_approver. The secret (ADMIN_APPROVE_SECRET) and the
 * one-time token (APPROVAL_TOKEN) come from the environment or a hidden prompt, never argv.
 *
 * Residual risk (OP2): a process of the same OS user as the operator can read the inbox
 * token and the operator's environment and run this command itself.
 */
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import type pg from 'pg';
import { hashToken } from '../auth/principal.js';
import { loadApproverConfig, verifySecret, type ApproverConfig } from '../config/approverEnv.js';
import type { Env } from '../config/env.js';
import { exportSummary, payloadHash, type ExportSummary } from '../policy/approval.js';
import { appendAuditInTransaction, hashArgs, inTransaction } from '../policy/audit.js';
import { canonicalJson } from '../policy/manifest.js';
import { actionSchema, type exportPayload, type updateStatusPayload } from '../policy/schemas.js';
import { Refusal, isMain, runCli, sayTo, withDatabase, type Say } from './common.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH = /^[0-9a-f]{64}$/;

export interface ApproveIo {
  readonly argv: readonly string[];
  readonly env: Env;
  readonly stdin: NodeJS.ReadableStream;
  readonly isTTY: boolean;
  readonly say: Say;
  /** Test seams, not options: replaces the prompt, and pauses once the task row is locked. */
  readonly confirm?: () => Promise<boolean>;
  readonly afterTaskLock?: () => Promise<void>;
}

/** One line from stdin, or '' at end of input. `hidden` suppresses the terminal echo. */
function readLine(stdin: NodeJS.ReadableStream, hidden: boolean): Promise<string> {
  const sink = new Writable({ write: (_chunk, _encoding, done) => done() });
  const lines = createInterface(hidden ? { input: stdin, output: sink, terminal: true } : { input: stdin, terminal: false });
  return new Promise((resolve) => {
    lines.once('line', (line) => {
      resolve(line);
      lines.close();
    });
    lines.once('close', () => resolve(''));
  });
}

async function secretFrom({ env, stdin, isTTY, say }: ApproveIo, name: string): Promise<string> {
  const value = env[name];
  if (value !== undefined && value !== '') return value;
  if (!isTTY) return '';
  say(`${name}:`);
  return readLine(stdin, true);
}

/** Refuses anything but the id and the one flag. Nothing given is ever echoed. */
function parse(argv: readonly string[]): { approvalId: string; expected: string | undefined } {
  if (argv.some((arg) => /^-+(admin[-_]approve[-_])?secret(=|$)/i.test(arg))) {
    throw new Refusal('APPROVAL_SECRET_INVALID');
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: { 'expected-payload-hash': { type: 'string' } },
      allowPositionals: true,
      strict: true,
    });
  } catch {
    throw new Refusal('USAGE_ERROR');
  }
  const [approvalId, ...rest] = parsed.positionals;
  // A further word may well be the secret.
  if (rest.length > 0) throw new Refusal('APPROVAL_SECRET_INVALID');
  if (approvalId === undefined) throw new Refusal('USAGE_ERROR');
  return { approvalId, expected: parsed.values['expected-payload-hash'] };
}

interface Shown {
  readonly actionType: string;
  readonly targetId: string;
  readonly targetVersion: number;
  readonly taskId: string;
  readonly tenantId: string;
  readonly requestedBy: string;
  readonly payload: unknown;
  readonly hash: Buffer;
}

/** What is printed and confirmed. It comes from the database, never from the inbox file. */
async function readProposal(client: pg.Client, approvalId: string): Promise<Shown> {
  const { rows } = await client.query<{
    action_type: string;
    target_id: string;
    target_version: number;
    task_id: string;
    tenant_id: string;
    requested_by_actor_id: string;
    frozen_payload_json: unknown;
    payload_hash: Buffer;
  }>(
    `SELECT a.action_type, a.target_id, a.target_version, a.task_id, a.tenant_id,
            t.requested_by_actor_id, a.frozen_payload_json, a.payload_hash
       FROM public.approvals a JOIN public.tasks t ON t.id = a.task_id
      WHERE a.id = $1`,
    [approvalId],
  );
  const [row] = rows;
  if (row === undefined) throw new Refusal('APPROVAL_TOKEN_INVALID');
  return {
    actionType: row.action_type,
    targetId: row.target_id,
    targetVersion: row.target_version,
    taskId: row.task_id,
    tenantId: row.tenant_id,
    requestedBy: row.requested_by_actor_id,
    payload: row.frozen_payload_json,
    hash: row.payload_hash,
  };
}

interface Locked {
  readonly task: {
    tenant_id: string;
    status: string;
    requested_by_token_id: string | null;
    requested_by_actor_id: string;
  };
  readonly approval: {
    tenant_id: string;
    task_id: string;
    action_type: 'UPDATE_STATUS' | 'EXPORT_CSV_DRYRUN';
    target_id: string;
    target_version: number;
    frozen_payload_json: unknown;
    payload_hash: Buffer;
    token_hash: Buffer;
    status: string;
    consumed_at: Date | null;
    expired: boolean;
    result_summary: unknown;
  };
}

interface Applied {
  readonly actionType: string;
  readonly exportSummary?: ExportSummary;
}

/**
 * Locks task, approval and ticket in that order, evaluates the refusals in the order of
 * REQ-APPR-011, then writes. A refusal is thrown, so the transaction rolls back.
 */
async function apply(
  client: pg.Client,
  config: ApproverConfig,
  approvalId: string,
  token: string,
  shown: Shown,
  afterTaskLock: ApproveIo['afterTaskLock'],
): Promise<Applied> {
  const started = process.hrtime.bigint();
  const task = (
    await client.query<Locked['task']>(
      `SELECT tenant_id, status, requested_by_token_id, requested_by_actor_id
         FROM public.tasks WHERE id = $1 FOR UPDATE`,
      [shown.taskId],
    )
  ).rows[0];
  if (task === undefined) throw new Error('the task is gone');
  await afterTaskLock?.();
  const approval = (
    await client.query<Locked['approval']>(
      // clock_timestamp: now() is the start of the transaction, before any wait for a lock.
      `SELECT tenant_id, task_id, action_type, target_id, target_version, frozen_payload_json,
              payload_hash, token_hash, status, consumed_at, result_summary,
              expires_at <= clock_timestamp() AS expired
         FROM public.approvals WHERE id = $1 FOR UPDATE`,
      [approvalId],
    )
  ).rows[0];
  if (approval === undefined) throw new Error('the approval is gone');
  const updatesStatus = approval.action_type === 'UPDATE_STATUS';
  // No tenant predicate: a ticket of another tenant must be seen, to be refused.
  const ticket =
    updatesStatus && UUID.test(approval.target_id)
      ? (
          await client.query<{ tenant_id: string; version: number }>(
            'SELECT tenant_id, version FROM public.ops_tickets WHERE id = $1 FOR UPDATE',
            [approval.target_id],
          )
        ).rows[0]
      : undefined;
  // Read without a lock: a revocation committing after this read is not seen. NULL (stdio)
  // matches no row, so it fails closed (OQ14).
  const requester = (
    await client.query<{ scopes: string[] }>(
      `SELECT scopes FROM public.api_tokens
        WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
      [task.requested_by_token_id, task.tenant_id],
    )
  ).rows[0];

  if (!hashToken(token).equals(approval.token_hash)) throw new Refusal('APPROVAL_TOKEN_INVALID');
  if (approval.consumed_at !== null || approval.status !== 'PENDING') throw new Refusal('APPROVAL_ALREADY_CONSUMED');
  if (approval.expired) throw new Refusal('APPROVAL_EXPIRED');
  if (task.status !== 'AWAITING_APPROVAL') throw new Refusal('APPROVAL_TASK_NOT_AWAITING');
  if (
    task.tenant_id !== approval.tenant_id ||
    approval.tenant_id !== shown.tenantId ||
    (updatesStatus && ticket?.tenant_id !== task.tenant_id)
  ) {
    throw new Refusal('APPROVAL_TENANT_MISMATCH');
  }
  if (requester === undefined) throw new Refusal('APPROVAL_REQUESTER_INVALID');
  const needed = updatesStatus ? ['write:task'] : ['write:task', 'read:db'];
  if (!needed.every((scope) => requester.scopes.includes(scope))) throw new Refusal('APPROVAL_SCOPE_MISSING');

  const recomputed = payloadHash({
    actionType: approval.action_type,
    targetId: approval.target_id,
    targetVersion: approval.target_version,
    taskId: approval.task_id,
    tenantId: approval.tenant_id,
    payload: approval.frozen_payload_json,
  });
  // Against the stored hash, and against the one the operator confirmed.
  if (!recomputed.equals(approval.payload_hash)) throw new Refusal('APPROVAL_PAYLOAD_HASH_MISMATCH');
  if (!recomputed.equals(shown.hash)) throw new Refusal('APPROVAL_PAYLOAD_HASH_MISMATCH');
  if (
    approval.action_type !== shown.actionType ||
    approval.task_id !== shown.taskId ||
    approval.target_id !== shown.targetId ||
    approval.target_version !== shown.targetVersion ||
    task.requested_by_actor_id !== shown.requestedBy
  ) {
    throw new Refusal('APPROVAL_PAYLOAD_HASH_MISMATCH');
  }
  // The row was written by another role: hold it to the request's own rules again.
  const action = actionSchema.safeParse({
    actionType: approval.action_type,
    targetId: approval.target_id,
    targetVersion: approval.target_version,
    payload: approval.frozen_payload_json,
  });
  if (!action.success) throw new Refusal('PAYLOAD_INVALID');
  let summary: ExportSummary | undefined;
  // A status change has no summary: a stored one was not written by the request.
  if (updatesStatus && approval.result_summary !== null) throw new Refusal('APPROVAL_PAYLOAD_HASH_MISMATCH');
  if (!updatesStatus) {
    summary = exportSummary(action.data.payload as typeof exportPayload._output);
    if (summary === undefined) throw new Refusal('EXPORT_TOO_LARGE');
    // Written at request time, since the approver cannot write it. It has to be what the
    // confirmed rows give.
    if (canonicalJson(summary) !== canonicalJson(approval.result_summary)) {
      throw new Refusal('APPROVAL_PAYLOAD_HASH_MISMATCH');
    }
  }
  if (updatesStatus && ticket?.version !== approval.target_version) {
    throw new Refusal('APPROVAL_TARGET_VERSION_STALE');
  }

  const once = (result: pg.QueryResult) => {
    if (result.rowCount !== 1) throw new Error('a row changed under the lock');
  };
  once(
    await client.query(
      `UPDATE public.approvals SET status = 'APPROVED', consumed_at = now(), approved_by = $2
        WHERE id = $1 AND payload_hash = $3 AND status = 'PENDING' AND consumed_at IS NULL AND expires_at > now()`,
      [approvalId, config.operatorId, shown.hash],
    ),
  );
  if (updatesStatus) {
    once(
      await client.query(
        'UPDATE public.ops_tickets SET status = $2, version = version + 1 WHERE id = $1 AND tenant_id = $3 AND version = $4',
        [approval.target_id, (action.data.payload as typeof updateStatusPayload._output).status, task.tenant_id, approval.target_version],
      ),
    );
  }
  once(
    await client.query("UPDATE public.tasks SET status = 'APPROVED' WHERE id = $1 AND tenant_id = $2", [
      shown.taskId,
      task.tenant_id,
    ]),
  );
  await appendAuditInTransaction(client, config.auditHmacKey, {
    traceId: randomUUID(),
    tenantId: task.tenant_id,
    actorId: config.operatorId,
    tokenId: null,
    toolName: 'approve',
    argsHmac: hashArgs(config.auditHmacKey, { approvalId }),
    durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
    outcome: 'OK',
    riskFlags: [],
  });
  return { actionType: approval.action_type, ...(summary === undefined ? {} : { exportSummary: summary }) };
}

export async function runApprove(io: ApproveIo): Promise<void> {
  const { approvalId, expected } = parse(io.argv);
  // Before anything is read: the flag stands in for a human, so tests only.
  if (expected !== undefined) {
    if (io.env['NODE_ENV'] !== 'test' || io.isTTY) throw new Refusal('EXPECTED_HASH_NOT_ALLOWED');
    if (!HEX_HASH.test(expected)) throw new Refusal('USAGE_ERROR');
  }
  const config = loadApproverConfig(io.env);
  const secret = await secretFrom(io, 'ADMIN_APPROVE_SECRET');
  if (secret === '' || !verifySecret(secret, config.secretHash)) throw new Refusal('APPROVAL_SECRET_INVALID');
  if (!UUID.test(approvalId)) throw new Refusal('APPROVAL_TOKEN_INVALID');
  // Checked inside the transaction only. A missing one matches no hash.
  const token = await secretFrom(io, 'APPROVAL_TOKEN');

  await withDatabase(config, async (client) => {
    const shown = await readProposal(client, approvalId);
    const hash = payloadHash(shown);
    if (!hash.equals(shown.hash) || (expected !== undefined && hash.toString('hex') !== expected)) {
      throw new Refusal('APPROVAL_PAYLOAD_HASH_MISMATCH');
    }
    io.say('Proposed action, as stored in the database:');
    for (const name of ['actionType', 'targetId', 'targetVersion', 'taskId', 'tenantId', 'requestedBy'] as const) {
      io.say(`  ${name}: ${JSON.stringify(shown[name])}`);
    }
    io.say(`  frozen_payload_json: ${JSON.stringify(shown.payload)}`);

    if (expected === undefined) {
      let confirmed = false;
      if (io.confirm !== undefined) {
        confirmed = await io.confirm();
      } else if (io.isTTY) {
        io.say('Type yes to apply:');
        confirmed = (await readLine(io.stdin, false)) === 'yes';
      }
      if (!confirmed) throw new Refusal('NOT_CONFIRMED');
    }

    const applied = await inTransaction(client, () =>
      apply(client, config, approvalId, token, shown, io.afterTaskLock),
    );
    io.say(JSON.stringify({ approvalId, status: 'APPROVED', ...applied }));
  });
}

if (isMain(import.meta.url)) {
  await runCli(() =>
    runApprove({
      argv: process.argv.slice(2),
      env: process.env,
      stdin: process.stdin,
      isTTY: process.stdin.isTTY === true,
      say: sayTo(process.stderr),
    }),
  );
}
