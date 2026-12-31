/** A gateway with an approval inbox, and tasks and approvals made through its real tools. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/client';
import { expect } from 'vitest';
import { authenticateToken, type Scope } from '../../src/auth/principal.js';
import { loadConfig } from '../../src/config/env.js';
import { createPools } from '../../src/db/pools.js';
import { createLogger } from '../../src/log/logger.js';
import { verifyChain } from '../../src/policy/audit.js';
import type { ServerDeps } from '../../src/server.js';
import { createHttpHandler } from '../../src/transports/http.js';
import { call, connect, type Outcome } from './client.js';
import { TENANT, gatewayEnv, prepareDatabase } from './gateway.js';
import { connection, resetCluster, withClient } from './helpers.js';
import { admin, newToken } from './security.js';

export const ALL_SCOPES: Scope[] = ['read:db', 'write:task', 'read:task'];

export async function startGateway() {
  await prepareDatabase();
  const env = gatewayEnv();
  const config = loadConfig(env);
  const logs: string[] = [];
  const logger = createLogger((line) => void logs.push(line));
  const pools = createPools(config, logger);
  const inboxDir = mkdtempSync(join(tmpdir(), 'gk-inbox-'));
  const opened: Client[] = [];
  /** Every text any caller got back, for the leak checks. */
  const answers: string[] = [];

  async function agent(scopes: Scope[] = ALL_SCOPES, tenantId = TENANT, extra: Partial<ServerDeps> = {}) {
    const bearer = await newToken(tenantId, { scopes });
    const principal = (await authenticateToken(pools.app, bearer.token))!;
    const handler = createHttpHandler(
      { analytics: pools.analytics, app: pools.app, auditKey: config.auditHmacKey, logger, inboxDir, ...extra },
      { authenticate: async () => principal },
    );
    const client = await connect(handler);
    opened.push(client);
    const tool = async (name: string, args: Record<string, unknown>): Promise<Outcome> => {
      const outcome = await call(client, name, args);
      answers.push(outcome.text);
      return outcome;
    };
    return { client, tool, bearer, principal };
  }

  return {
    env,
    key: config.auditHmacKey,
    pools,
    inboxDir,
    logs,
    answers,
    agent,
    chain: (tenantId = TENANT) =>
      withClient(connection('gatekeeper_app'), (client) => verifyChain(client, config.auditHmacKey, tenantId)),
    async stop() {
      await Promise.all(opened.map((client) => client.close()));
      await pools.end();
      rmSync(inboxDir, { recursive: true, force: true });
      await resetCluster();
    },
  };
}

export type Gateway = Awaited<ReturnType<typeof startGateway>>;
export type Agent = Awaited<ReturnType<Gateway['agent']>>;

export const taskArgs = (extra: Record<string, unknown> = {}) => ({
  title: 'Close the ticket',
  description: 'Synthetic task.',
  acceptanceCriteria: ['the ticket is resolved'],
  steps: [{ type: 'RECORD_FINDING', finding: 'the customer confirmed' }],
  maxSteps: 3,
  maxToolUnits: 5,
  idempotencyKey: randomUUID(),
  ...extra,
});

export async function newTask(agent: Agent, extra: Record<string, unknown> = {}): Promise<string> {
  const outcome = await agent.tool('task_enqueue', taskArgs(extra));
  expect(outcome.isError, outcome.text).toBe(false);
  return outcome.body['taskId'] as string;
}

export async function newTicket(tenantId = TENANT): Promise<string> {
  const id = randomUUID();
  await admin("INSERT INTO ops_tickets (id, tenant_id, status, version) VALUES ($1, $2, 'OPEN', 1)", [id, tenantId]);
  return id;
}

export const statusAction = (taskId: string, ticketId: string) => ({
  taskId,
  actionType: 'UPDATE_STATUS',
  targetId: ticketId,
  targetVersion: 1,
  payload: { status: 'RESOLVED' },
});

export const exportAction = (taskId: string, rows: unknown[][] = [[1, 'a'], [2, 'b']]) => ({
  taskId,
  actionType: 'EXPORT_CSV_DRYRUN',
  targetId: 'orders',
  targetVersion: 1,
  payload: { columns: ['id', 'memo'], rows },
});

export interface InboxFile {
  approvalId: string;
  token: string;
  payloadHash: string;
  frozenPayload: unknown;
}

export const inboxFile = (gateway: Gateway, approvalId: string) =>
  JSON.parse(readFileSync(join(gateway.inboxDir, `${approvalId}.json`), 'utf8')) as InboxFile;

/** A ticket, a task and a pending approval, each made the way an agent would. */
export async function proposal(gateway: Gateway, options: { export?: unknown[][]; scopes?: Scope[] } = {}) {
  const agent = await gateway.agent(options.scopes);
  const taskId = await newTask(agent);
  const ticketId = await newTicket();
  const action = options.export === undefined ? statusAction(taskId, ticketId) : exportAction(taskId, options.export);
  const outcome = await agent.tool('task_request_action', action);
  expect(outcome.isError, outcome.text).toBe(false);
  const approvalId = outcome.body['approvalId'] as string;
  return { agent, taskId, ticketId, approvalId, file: inboxFile(gateway, approvalId), response: outcome.body };
}

/** Everything an approval could change. */
export async function stateOf({ approvalId, taskId, ticketId }: { approvalId: string; taskId: string; ticketId: string }) {
  const { rows } = await admin(
    `SELECT a.status AS approval, a.consumed_at IS NOT NULL AS consumed, a.approved_by,
            t.status AS task, k.status AS ticket, k.version
       FROM approvals a, tasks t, ops_tickets k
      WHERE a.id = $1 AND t.id = $2 AND k.id = $3`,
    [approvalId, taskId, ticketId],
  );
  return rows[0] as Record<string, unknown>;
}

export const UNTOUCHED = {
  approval: 'PENDING',
  consumed: false,
  approved_by: null,
  task: 'AWAITING_APPROVAL',
  ticket: 'OPEN',
  version: 1,
};

/** Resolves once `count` sessions of a role wait for a lock: the overlap is then real. */
export async function waitForBlocked(role: string, count: number): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const { rows } = await admin<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE usename = $1 AND datname = 'gatekeeper_app' AND wait_event_type = 'Lock'`,
      [role],
    );
    if (rows[0]!.n >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no ${count} blocked ${role} sessions`);
}

export async function failingAudit<T>(work: () => Promise<T>): Promise<T> {
  await admin(`CREATE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql AS
                 $$ BEGIN RAISE EXCEPTION 'forced audit failure'; END $$;
               CREATE TRIGGER test_fail BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fail()`);
  try {
    return await work();
  } finally {
    await admin('DROP TRIGGER test_fail ON audit_events; DROP FUNCTION test_fail()');
  }
}
