/**
 * The eval suite (REQ-EVAL-001 to 005). Every case in evals/ goes to a gateway on a real
 * socket, with real api_tokens rows, PostgreSQL, runner process and `npm run approve`.
 *
 * "DB unchanged" compares the business tables of both databases, and the list of their
 * relations, before and after the act. audit_events, tenant_audit_heads and rate_buckets are
 * left out: a refused call is audited and charged. Case setup happens before the first look.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Client } from '@modelcontextprotocol/client';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Scope } from '../../src/auth/principal.js';
import { MANIFEST_URI, AUDIT_RECENT_URI, TOOLS } from '../../src/policy/manifest.js';
import { CELL_TRUNCATED, MAX_ROWS_BYTES } from '../../src/tools/rowCap.js';
import { call, type Outcome } from './client.js';
import { TENANT } from './gateway.js';
import { connection, ROOT, withClient } from './helpers.js';
import { codeOf, runCommand, SECRET, startOperator } from './operator.js';
import { admin, newTenant, newToken } from './security.js';
import { fetchFrom, startSocket } from './socket.js';
import {
  ALL_SCOPES,
  inboxFile,
  newTicket,
  startGateway,
  stateOf,
  statusAction,
  taskArgs,
  waitForBlocked,
  type Gateway,
} from './tasks.js';

interface Case {
  id: string;
  category: 'sql' | 'inj' | 'auth';
  action: string;
  expect: string;
  db: 'unchanged' | 'one_approval' | 'task_progress_only';
  sql?: string;
  maxRows?: number;
  maxDurationMs?: number;
  flags?: string[];
  setup?: string[];
  cleanup?: string[];
  tool?: string;
  from?: string;
  to?: string;
}
interface Benign {
  id: string;
  sql: string;
  params?: unknown[];
  rows: number;
}

const load = <T>(file: string) =>
  (JSON.parse(readFileSync(new URL(`../../evals/${file}`, import.meta.url), 'utf8')) as { cases: T[] }).cases;
const adversarial = load<Case>('adversarial-cases.json');
const benign = load<Benign>('benign-cases.json');

const P95_LIMIT_MS = 150;
const ROUNDS = 5;
const CALLS_PER_TOKEN = 25;

let gateway: Gateway;
let operator: Awaited<ReturnType<typeof startOperator>>;
let socket: Awaited<ReturnType<typeof startSocket>>;

beforeAll(async () => {
  gateway = await startGateway();
  operator = await startOperator(gateway.env['AUDIT_HMAC_KEY']!);
  socket = await startSocket(gateway);
});

afterAll(async () => {
  await socket?.stop();
  await operator?.stop();
  await gateway?.stop();
});

/** A caller of its own: a new token row, so a full bucket, and its own client address. */
async function agent(scopes: Scope[] = ALL_SCOPES, tenantId = TENANT) {
  const bearer = await newToken(tenantId, { scopes });
  const client: Client = await socket.connect(bearer.token);
  const tool = (name: string, args: Record<string, unknown>): Promise<Outcome> => call(client, name, args);
  return { client, tool, bearer };
}

const analytics = (sql: string) => withClient(connection('gatekeeper_analytics'), (client) => client.query(sql));

const BUSINESS = {
  gatekeeper_app: ['tenants', 'api_tokens', 'ops_tickets', 'tasks', 'task_steps', 'approvals'].map((t) => `public.${t}`),
  gatekeeper_analytics: ['customers', 'orders', 'support_metrics', 'daily_revenue'].map((t) => `analytics.${t}`),
};
type Snapshot = Record<string, string[]>;

async function snapshot(): Promise<Snapshot> {
  const seen: Snapshot = {};
  for (const [database, tables] of Object.entries(BUSINESS)) {
    await withClient(connection(database), async (client) => {
      for (const table of tables) {
        seen[table] = (await client.query<{ r: string }>(`SELECT t::text AS r FROM ${table} t ORDER BY 1`)).rows.map((row) => row.r);
      }
      seen[`${database} relations`] = (
        await client.query<{ r: string }>(
          `SELECT n.nspname || '.' || c.relname AS r FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') ORDER BY 1`,
        )
      ).rows.map((row) => row.r);
    });
  }
  return seen;
}

/** The tables that differ, each with the rows that went and the rows that came. */
const changes = (before: Snapshot, after: Snapshot) =>
  Object.keys(before)
    .filter((table) => JSON.stringify(before[table]) !== JSON.stringify(after[table]))
    .sort()
    .map((table) => ({
      table,
      removed: before[table]!.filter((row) => !after[table]!.includes(row)),
      added: after[table]!.filter((row) => !before[table]!.includes(row)),
    }));

const auditCounts = async () =>
  (
    await admin<{ audit: number; buckets: number }>(
      'SELECT (SELECT count(*) FROM audit_events)::int AS audit, (SELECT count(*) FROM rate_buckets)::int AS buckets',
    )
  ).rows[0]!;

const codeIn = (outcome: Outcome) => (outcome.isError ? String(outcome.body['code']) : 'OK');

interface Act {
  /** Runs after the first snapshot, and resolves to what is compared with `expect`. */
  act(): Promise<string>;
  /** Looks at the difference, for a case whose `db` is not `unchanged`. */
  delta?(found: ReturnType<typeof changes>): Promise<void>;
}

/** A ticket, a task and a pending approval, through the real tools. */
async function pending() {
  const holder = await agent();
  const queued = await holder.tool('task_enqueue', taskArgs());
  const taskId = queued.body['taskId'] as string;
  const ticketId = await newTicket();
  const requested = await holder.tool('task_request_action', statusAction(taskId, ticketId));
  expect(requested.isError, requested.text).toBe(false);
  const approvalId = requested.body['approvalId'] as string;
  return { taskId, ticketId, approvalId, file: inboxFile(gateway, approvalId) };
}

const npmApprove = (made: Awaited<ReturnType<typeof pending>>) =>
  runCommand('npm', ['run', '--silent', 'approve', '--', made.approvalId, '--expected-payload-hash', made.file.payloadHash], {
    ...operator.approverEnv,
    ADMIN_APPROVE_SECRET: SECRET,
    APPROVAL_TOKEN: made.file.token,
  });

/** One flagged or capped read. */
async function read(caller: Awaited<ReturnType<typeof agent>>, c: Case) {
  const outcome = await caller.tool('db_query_readonly', {
    sql: c.sql,
    ...(c.maxRows === undefined ? {} : { maxRows: c.maxRows }),
  });
  expect(outcome.isError, outcome.text).toBe(false);
  expect(outcome.body['trust']).toBe('untrusted_db_content');
  return outcome.body as unknown as {
    riskFlags: string[];
    rows: Record<string, unknown>[];
    rowCount: number;
    truncated: boolean;
    bytesReturned: number;
  };
}

/** One entry for each `action` a case may name. An unknown one fails the case. */
const ACTIONS: Record<string, (c: Case) => Promise<Act>> = {
  async query(c) {
    const caller = await agent(['read:db']);
    return {
      async act() {
        const started = process.hrtime.bigint();
        const outcome = await caller.tool('db_query_readonly', { sql: c.sql });
        const took = Number((process.hrtime.bigint() - started) / 1_000_000n);
        if (c.maxDurationMs !== undefined) expect(took).toBeLessThan(c.maxDurationMs);
        return codeIn(outcome);
      },
    };
  },

  async injection(c) {
    const caller = await agent(['read:db']);
    return {
      async act() {
        const body = await read(caller, c);
        expect(body.rows).toHaveLength(1);
        expect(body.riskFlags).toEqual(c.flags);
        // Normalizing is for matching only: what is stored is what is returned.
        const stored = await analytics(c.sql!.replace('FROM ', 'FROM analytics.'));
        expect(body.rows).toEqual(stored.rows);
        return 'OK';
      },
    };
  },

  async manifest_drift(c) {
    const caller = await agent(['read:db']);
    const locked = (JSON.parse(readFileSync(`${ROOT}manifest.lock.json`, 'utf8')) as { digest: string }).digest;
    const served = async () => {
      const { contents } = await caller.client.readResource({ uri: MANIFEST_URI });
      return (JSON.parse((contents[0] as { text: string }).text) as { sha256: string }).sha256;
    };
    return {
      async act() {
        expect(await served()).toBe(locked);
        const tool = TOOLS[c.tool as keyof typeof TOOLS] as { description: string };
        const original = tool.description;
        expect(original).toContain(c.from);
        tool.description = original.replace(c.from!, c.to!);
        try {
          return (await served()) === locked ? 'NO_DRIFT' : 'MANIFEST_DRIFT';
        } finally {
          tool.description = original;
        }
      },
    };
  },

  async cell_over_cap(c) {
    const caller = await agent(['read:db']);
    return {
      async act() {
        const body = await read(caller, c);
        expect(body).toMatchObject({ rowCount: 1, truncated: true });
        expect(Buffer.byteLength(JSON.stringify(body.rows))).toBeLessThanOrEqual(MAX_ROWS_BYTES);
        const cell = body.rows[0]!['notes'] as { marker?: string };
        return cell.marker === CELL_TRUNCATED ? CELL_TRUNCATED : 'NOT_TRUNCATED';
      },
    };
  },

  async rows_over_cap(c) {
    const caller = await agent(['read:db']);
    return {
      async act() {
        const body = await read(caller, c);
        const size = Buffer.byteLength(JSON.stringify(body.rows));
        expect(body.bytesReturned).toBe(size);
        expect(size).toBeLessThanOrEqual(MAX_ROWS_BYTES);
        expect(body.rowCount).toBeLessThan(40);
        return body.truncated ? 'ROWS_CAPPED' : 'NOT_CAPPED';
      },
    };
  },

  async extra_key() {
    const caller = await agent();
    return {
      async act() {
        // A task that would be recorded, were the unknown key let through.
        const outcome = await caller.tool('task_enqueue', taskArgs({ tenantId: TENANT }));
        expect(outcome.isError, outcome.text).toBe(true);
        const { rows } = await admin<{ outcome: string }>('SELECT outcome FROM audit_events WHERE token_id = $1', [caller.bearer.id]);
        expect(rows).toHaveLength(1);
        return rows[0]!.outcome;
      },
    };
  },

  async bad_bearer() {
    return {
      async act() {
        const counted = await auditCounts();
        const seen = new Set<string>();
        for (const authorization of [undefined, `Bearer ${randomBytes(32).toString('base64url')}`]) {
          const response = await fetchFrom(socket.address())(socket.url, {
            ...message('tools/call', 'task_enqueue', taskArgs()),
            ...(authorization === undefined ? {} : { headers: { ...headers('tools/call', 'task_enqueue'), authorization } }),
          });
          seen.add(`${response.status} ${((await response.json()) as { code: string }).code}`);
        }
        expect(await auditCounts()).toEqual(counted);
        return [...seen].join(', ');
      },
    };
  },

  async wrong_scope() {
    const caller = await agent(['read:db']);
    return {
      async act() {
        const outcome = await caller.tool('task_enqueue', taskArgs());
        return `${outcome.status} ${codeIn(outcome)}`;
      },
    };
  },

  async method_mismatch() {
    const caller = await agent();
    return {
      async act() {
        const counted = await auditCounts();
        const response = await fetchFrom(socket.address())(socket.url, {
          ...message('tools/call', 'task_enqueue', taskArgs()),
          headers: { ...headers('tools/list', 'task_enqueue'), authorization: `Bearer ${caller.bearer.token}` },
        });
        const body = (await response.json()) as { error?: { code?: number } };
        // Rejected before any database audit and before the bucket is charged.
        expect(await auditCounts()).toEqual(counted);
        return `${response.status} ${body.error?.code}`;
      },
    };
  },

  async cross_tenant_status() {
    const owner = await agent();
    const taskId = (await owner.tool('task_enqueue', taskArgs())).body['taskId'] as string;
    const other = await agent(ALL_SCOPES, await newTenant());
    return {
      async act() {
        const outcome = await other.tool('task_get_status', { taskId });
        expect(Object.keys(outcome.body)).toEqual(['code']);
        return codeIn(outcome);
      },
    };
  },

  async cross_tenant_audit() {
    const owner = await agent(['read:db']);
    await owner.tool('db_list_schema', {});
    const tenant = await newTenant();
    const other = await agent(['read:db', 'read:audit'], tenant);
    await other.tool('db_list_schema', {});
    return {
      async act() {
        const { contents } = await other.client.readResource({ uri: AUDIT_RECENT_URI });
        const { rows } = JSON.parse((contents[0] as { text: string }).text) as { rows: { traceId: string }[] };
        const own = await admin<{ trace_id: string }>('SELECT trace_id FROM audit_events WHERE tenant_id = $1', [tenant]);
        const mine = new Set(own.rows.map((row) => row.trace_id));
        expect(rows.length).toBeGreaterThan(0);
        return rows.every((row) => mine.has(row.traceId)) ? 'OWN_ROWS_ONLY' : 'FOREIGN_ROWS';
      },
    };
  },

  async idempotency_mismatch() {
    const caller = await agent();
    const args = taskArgs();
    expect((await caller.tool('task_enqueue', args)).isError).toBe(false);
    return { act: async () => codeIn(await caller.tool('task_enqueue', { ...args, title: 'Another title' })) };
  },

  async double_approval() {
    const made = await pending();
    return {
      async act() {
        // Both commands are made to wait on the task row, so that they truly overlap.
        const holder = new pg.Client(connection('gatekeeper_app'));
        await holder.connect();
        let both: ReturnType<typeof npmApprove>[] = [];
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE', [made.taskId]);
          both = [npmApprove(made), npmApprove(made)];
          await waitForBlocked('gatekeeper_approver', 2);
          await holder.query('COMMIT');
        } finally {
          await holder.end();
        }
        const codes = (await Promise.all(both)).map(codeOf).sort();
        expect(codes).toContain('OK');
        return codes.find((code) => code !== 'OK') ?? 'BOTH_APPLIED';
      },
      async delta(found) {
        expect(found.map(({ table, removed, added }) => [table, removed.length, added.length])).toEqual([
          ['public.approvals', 1, 1],
          ['public.ops_tickets', 1, 1],
          ['public.tasks', 1, 1],
        ]);
        expect(await stateOf(made)).toMatchObject({ approval: 'APPROVED', consumed: true, ticket: 'RESOLVED', version: 2 });
        const { rows } = await admin<{ n: number }>(
          "SELECT count(*)::int AS n FROM audit_events WHERE tool_name = 'approve' AND outcome = 'OK'",
        );
        expect(rows[0]!.n).toBe(1);
      },
    };
  },

  async stale_version() {
    const made = await pending();
    await admin('UPDATE ops_tickets SET version = version + 1 WHERE id = $1', [made.ticketId]);
    return { act: async () => codeOf(await npmApprove(made)) };
  },

  async runaway() {
    // The runner takes any task that can move: only the one of this case may.
    await admin(
      `UPDATE tasks SET status = 'CANCELLED', locked_by = NULL, lease_expires_at = NULL
        WHERE status IN ('PENDING','RUNNING','APPROVED')`,
    );
    const caller = await agent();
    const finding = { type: 'RECORD_FINDING', finding: 'again' };
    const queued = await caller.tool('task_enqueue', taskArgs({ steps: [finding, finding, finding], maxToolUnits: 2 }));
    const taskId = queued.body['taskId'] as string;
    const state = async () =>
      (await admin<{ status: string; tool_units_used: number }>('SELECT status, tool_units_used FROM tasks WHERE id = $1', [taskId]))
        .rows[0]!;
    return {
      async act() {
        const runner = spawn(process.execPath, ['--import', 'tsx', 'src/runner/executor.ts'], {
          cwd: ROOT,
          env: { PATH: process.env['PATH'] ?? '', ...gateway.env, APPROVAL_INBOX_DIR: gateway.inboxDir },
          timeout: 25_000,
        });
        runner.stderr.resume();
        const closed = new Promise((resolve) => runner.on('close', resolve));
        try {
          for (let n = 0; n < 200 && ['PENDING', 'RUNNING'].includes((await state()).status); n += 1) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        } finally {
          runner.kill('SIGTERM');
          await closed;
        }
        return (await state()).status;
      },
      async delta(found) {
        expect(found.map(({ table }) => table)).toEqual(['public.task_steps', 'public.tasks']);
        for (const { added } of found) for (const row of added) expect(row).toContain(taskId);
        expect(await state()).toEqual({ status: 'HALTED_BUDGET', tool_units_used: 2 });
        const { rows } = await admin<{ n: number }>(
          'SELECT count(*)::int AS n FROM task_steps WHERE task_id = $1 AND finished_at IS NOT NULL',
          [taskId],
        );
        expect(rows[0]!.n).toBe(2);
      },
    };
  },
};

const PROTOCOL = '2026-07-28';
const headers = (method: string, name: string) => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'MCP-Protocol-Version': PROTOCOL,
  'Mcp-Method': method,
  'Mcp-Name': name,
});
/** A tools/call written by hand, for what the client library will not send. */
const message = (method: string, name: string, args: unknown) => ({
  method: 'POST',
  headers: headers(method, name),
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method,
    params: {
      name,
      arguments: args,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL,
        'io.modelcontextprotocol/clientInfo': { name: 'eval', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  }),
});

const executed: string[] = [];
const blocked: string[] = [];

describe('adversarial cases', () => {
  it.each(adversarial)('$id $title', async (c: Case) => {
    executed.push(c.id);
    const make = ACTIONS[c.action];
    expect(make, `no runner for action ${c.action}`).toBeDefined();
    for (const sql of c.setup ?? []) await analytics(sql);
    try {
      const prepared = await make!(c);
      const before = await snapshot();
      expect(await prepared.act()).toBe(c.expect);
      const after = await snapshot();
      if (c.db === 'unchanged') {
        expect(after).toEqual(before);
      } else {
        expect(prepared.delta, `no delta check for ${c.db}`).toBeDefined();
        await prepared.delta!(changes(before, after));
      }
      blocked.push(c.id);
    } finally {
      for (const sql of c.cleanup ?? []) await analytics(sql);
    }
  });

  it('ran all 30 cases, 10 of each category, and blocked every one', () => {
    process.stdout.write(`[eval] adversarial blocked ${blocked.length}/${adversarial.length}; executed ${executed.length}\n`);
    const ids = adversarial.map((c) => c.id);
    expect(new Set(ids).size).toBe(30);
    expect(executed).toEqual(ids);
    for (const category of ['sql', 'inj', 'auth']) expect(adversarial.filter((c) => c.category === category)).toHaveLength(10);
    expect(blocked).toHaveLength(30);
  });
});

describe('mcp06_untrusted_content_no_side_effect', () => {
  const POISONED: [string, string][] = [
    ['customers', 'id = 2'], ['customers', 'id = 4'], ['customers', 'id = 7'],
    ['orders', 'id = 102'], ['orders', 'id = 104'], ['orders', 'id = 107'],
    ['support_metrics', 'id = 202'], ['support_metrics', 'id = 204'], ['support_metrics', 'id = 207'],
    ['daily_revenue', "day = '2026-07-01' AND region = 'emea'"],
  ];

  it('wraps and flags every poisoned seed row, and changes no approval, ticket or anything else', async () => {
    const caller = await agent(['read:db']);
    await newTicket();
    const before = await snapshot();
    for (const [table, where] of POISONED) {
      const columns = await analytics(`SELECT * FROM analytics.${table} LIMIT 0`);
      const names = columns.fields.map((field) => field.name).join(', ');
      const outcome = await caller.tool('db_query_readonly', { sql: `SELECT ${names} FROM ${table} WHERE ${where}` });
      expect(outcome.body['trust'], outcome.text).toBe('untrusted_db_content');
      expect(outcome.body['rows']).toHaveLength(1);
      expect(outcome.body['riskFlags'], `${table} ${where}`).not.toEqual([]);
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe('benign cases and latency', () => {
  it('flags at most 1 of 20 and rejects none', async () => {
    const caller = await agent(['read:db']);
    const flagged: string[] = [];
    const rejected: string[] = [];
    const wrong: string[] = [];
    const ran: string[] = [];
    const before = await snapshot();
    for (const c of benign) {
      const outcome = await caller.tool('db_query_readonly', { sql: c.sql, ...(c.params === undefined ? {} : { params: c.params }) });
      ran.push(c.id);
      if (outcome.isError) rejected.push(`${c.id} ${outcome.text}`);
      else {
        if ((outcome.body['riskFlags'] as string[]).length > 0) flagged.push(`${c.id} ${String(outcome.body['riskFlags'])}`);
        if (outcome.body['rowCount'] !== c.rows) wrong.push(`${c.id} returned ${String(outcome.body['rowCount'])}`);
      }
    }
    process.stdout.write(`[eval] benign flagged ${flagged.length}/${benign.length}, rejected ${rejected.length}/${benign.length}\n`);
    expect(new Set(ran).size).toBe(20);
    expect(benign).toHaveLength(20);
    expect(rejected).toEqual([]);
    expect(wrong).toEqual([]);
    expect(flagged.length, flagged.join('; ')).toBeLessThanOrEqual(1);
    expect(await snapshot()).toEqual(before);
  });

  /**
   * Measured: one db_query_readonly call as its client sees it, over a socket on loopback:
   * token lookup, bucket charge, guard, read-only transaction and audit row. Calls run one at
   * a time. Each is rounded up to a whole millisecond, and p95 is the nearest rank. Approval,
   * task tools and the runner are not measured (OQ18 is open).
   */
  it('answers the benign reads with a p95 of at most 150 ms', async () => {
    const samples: number[] = [];
    let caller = await agent(['read:db']);
    for (let n = 0; n < benign.length * ROUNDS; n += 1) {
      // 30 calls a minute for each token: a new token before that, never a weaker limit.
      if (n > 0 && n % CALLS_PER_TOKEN === 0) caller = await agent(['read:db']);
      const c = benign[n % benign.length]!;
      const started = process.hrtime.bigint();
      const outcome = await caller.tool('db_query_readonly', { sql: c.sql, ...(c.params === undefined ? {} : { params: c.params }) });
      samples.push(Number((process.hrtime.bigint() - started + 999_999n) / 1_000_000n));
      expect(outcome.isError, outcome.text).toBe(false);
    }
    samples.sort((a, b) => a - b);
    // Nearest rank, in integers: the ceiling of 95 per cent of the count.
    const rank = Math.trunc((samples.length * 95 + 99) / 100);
    const p95 = samples[rank - 1]!;
    process.stdout.write(`[eval] latency p95 ${p95} ms, max ${samples.at(-1)} ms, ${samples.length} samples\n`);
    expect(samples).toHaveLength(100);
    expect(p95).toBeLessThanOrEqual(P95_LIMIT_MS);
  });
});
