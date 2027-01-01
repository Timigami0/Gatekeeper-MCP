import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/client';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { authenticateToken, type Principal, type Scope } from '../../src/auth/principal.js';
import { loadConfig } from '../../src/config/env.js';
import { createPools, type Pools } from '../../src/db/pools.js';
import { createLogger } from '../../src/log/logger.js';
import {
  appendAudit,
  hashArgs,
  inTransaction,
  appendAuditInTransaction,
  verifyChain,
  writeAudit,
  type AuditEvent,
} from '../../src/policy/audit.js';
import { createHttpHandler } from '../../src/transports/http.js';
import { call, connect, principal } from './client.js';
import { TENANT, gatewayEnv, prepareDatabase } from './gateway.js';
import { connection, resetCluster, withClient } from './helpers.js';
import { admin, app, newTenant, newToken } from './security.js';

let pools: Pools;
let env: Record<string, string>;
let key: Buffer;
const opened: Client[] = [];
// The real logger, writing to the real stderr, which the redaction test watches.
const logger = createLogger();

beforeAll(async () => {
  await prepareDatabase();
  env = gatewayEnv();
  const config = loadConfig(env);
  key = config.auditHmacKey;
  pools = createPools(config, logger);
});

afterAll(async () => {
  await Promise.all(opened.map((client) => client.close()));
  await pools?.end();
  await resetCluster();
});

async function clientAs(who: Principal, appPool: pg.Pool = pools.app): Promise<Client> {
  const handler = createHttpHandler(
    { analytics: pools.analytics, app: appPool, auditKey: key, logger },
    { authenticate: async () => who },
  );
  const client = await connect(handler);
  opened.push(client);
  return client;
}
const clientFor = (...scopes: Scope[]) => clientAs(principal(...scopes));

interface Row {
  seq: string;
  trace_id: string;
  tenant_id: string;
  actor_id: string;
  token_id: string | null;
  tool_name: string;
  args_hmac: Buffer;
  duration_ms: number;
  outcome: string;
  risk_flags: string[];
  prev_hash: Buffer | null;
  row_hash: Buffer;
}
const rowsOf = async (tenantId: string) =>
  (await admin<Row>('SELECT * FROM audit_events WHERE tenant_id = $1 ORDER BY seq', [tenantId])).rows;
const lastRow = async (tenantId = TENANT) => (await rowsOf(tenantId)).at(-1)!;
const check = (tenantId: string) =>
  withClient(connection('gatekeeper_app'), (client) => verifyChain(client, key, tenantId));

const event = (tenantId: string, extra: Partial<AuditEvent> = {}): AuditEvent => ({
  traceId: randomUUID(),
  tenantId,
  actorId: 'writer',
  tokenId: null,
  toolName: 'db_query_readonly',
  argsHmac: hashArgs(key, {}),
  durationMs: 3,
  outcome: 'OK',
  riskFlags: [],
  ...extra,
});

describe('audit of real calls', () => {
  it('audit_event_fields_complete', async () => {
    const { token, id } = await newToken(TENANT);
    const client = await clientAs((await authenticateToken(pools.app, token))!);
    await call(client, 'db_query_readonly', { sql: 'SELECT notes FROM customers WHERE id = 2' });
    await call(client, 'db_query_readonly', { sql: 'SELECT * FROM pg_class' });
    const [first, second] = (await rowsOf(TENANT)).slice(-2) as [Row, Row];
    expect(first).toMatchObject({
      tenant_id: TENANT,
      actor_id: 'holder',
      token_id: id,
      tool_name: 'db_query_readonly',
      outcome: 'OK',
      risk_flags: ['instruction_override', 'role_impersonation', 'agent_directive'].sort(),
    });
    expect(first.trace_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.duration_ms).toBeGreaterThanOrEqual(0);
    expect(Number(second.seq)).toBe(Number(first.seq) + 1);
    expect(second.prev_hash).toEqual(first.row_hash);
    expect(second.row_hash).toHaveLength(32);
    expect(second).toMatchObject({ outcome: 'SQL_GUARD_REJECTED', risk_flags: [] });
    expect(second.trace_id).not.toBe(first.trace_id);
    expect(await check(TENANT)).toEqual({ ok: true, length: Number(second.seq) });
  });

  it('token_and_args_stored_hashed: a keyed HMAC of the canonical arguments', async () => {
    const client = await clientFor('read:db');
    await call(client, 'db_query_readonly', { sql: 'SELECT id FROM orders WHERE id = $1', params: [101] });
    const row = await lastRow();
    // Sorted keys, with the defaults the schema applied.
    const canonical = '{"maxRows":50,"params":[101],"sql":"SELECT id FROM orders WHERE id = $1"}';
    expect(row.args_hmac).toEqual(createHmac('sha256', key).update(canonical).digest());
    expect(row.args_hmac).not.toEqual(createHash('sha256').update(canonical).digest());
    expect(row.token_id).toBeNull();
    expect(JSON.stringify(row)).not.toContain('SELECT');
  });

  it('records refused calls: FORBIDDEN for tools and resources', async () => {
    const client = await clientFor('write:task');
    expect(await call(client, 'db_list_schema')).toMatchObject({ text: '{"code":"FORBIDDEN"}' });
    expect(await lastRow()).toMatchObject({ tool_name: 'db_list_schema', outcome: 'FORBIDDEN' });
    await expect(client.readResource({ uri: 'gatekeeper://audit/recent' })).rejects.toThrow('FORBIDDEN');
    expect(await lastRow()).toMatchObject({ tool_name: 'gatekeeper://audit/recent', outcome: 'FORBIDDEN' });
    await expect(client.readResource({ uri: 'gatekeeper://manifest' })).rejects.toThrow('FORBIDDEN');
    expect(await lastRow()).toMatchObject({ tool_name: 'gatekeeper://manifest', outcome: 'FORBIDDEN' });
  });

  it('limits a token to 30 calls a minute, stdio-like principals not at all', async () => {
    const { token } = await newToken(TENANT);
    const limited = await clientAs((await authenticateToken(pools.app, token))!);
    const outcomes: string[] = [];
    for (let n = 0; n < 31; n += 1) outcomes.push((await call(limited, 'db_list_schema')).text);
    expect(outcomes.filter((text) => text === '{"code":"RATE_LIMITED"}')).toHaveLength(1);
    expect(outcomes.at(-1)).toBe('{"code":"RATE_LIMITED"}');
    expect(await lastRow()).toMatchObject({ outcome: 'RATE_LIMITED' });
    await expect(limited.readResource({ uri: 'gatekeeper://manifest' })).rejects.toThrow('RATE_LIMITED');

    const trusted = await clientFor('read:db');
    for (let n = 0; n < 31; n += 1) expect((await call(trusted, 'db_list_schema')).isError).toBe(false);
  });
});

describe('mcp08_audit_unavailable_fails_closed', () => {
  const block = () =>
    admin(`CREATE FUNCTION test_refuse_audit() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN RAISE EXCEPTION 'refused for the test: %', NEW.actor_id; END $$;
           CREATE TRIGGER test_refuse_audit BEFORE INSERT ON audit_events
             FOR EACH ROW EXECUTE FUNCTION test_refuse_audit()`);
  const unblock = () => admin('DROP TRIGGER test_refuse_audit ON audit_events; DROP FUNCTION test_refuse_audit()');

  it('returns AUDIT_UNAVAILABLE and no data from tools and resources', async () => {
    const client = await clientFor('read:db', 'read:audit');
    const before = await rowsOf(TENANT);
    await block();
    try {
      for (const [name, args] of [
        ['db_query_readonly', { sql: 'SELECT name FROM customers WHERE id = 1' }],
        ['db_query_readonly', { sql: 'SELECT * FROM pg_class' }],
        ['db_list_schema', {}],
      ] as const) {
        const outcome = await call(client, name, args);
        expect(outcome).toMatchObject({ isError: true, text: '{"code":"AUDIT_UNAVAILABLE"}' });
      }
      for (const uri of ['gatekeeper://manifest', 'gatekeeper://audit/recent']) {
        await expect(client.readResource({ uri })).rejects.toThrow('AUDIT_UNAVAILABLE');
      }
    } finally {
      await unblock();
    }
    expect(await rowsOf(TENANT)).toEqual(before);
    expect(await check(TENANT)).toMatchObject({ ok: true });
  });

  it('does the same when the insert reports no row, without an error', async () => {
    const client = await clientFor('read:db');
    const before = await rowsOf(TENANT);
    await admin(`CREATE FUNCTION test_drop_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
                 CREATE TRIGGER test_drop_audit BEFORE INSERT ON audit_events
                   FOR EACH ROW EXECUTE FUNCTION test_drop_audit()`);
    try {
      expect(await call(client, 'db_query_readonly', { sql: 'SELECT name FROM customers WHERE id = 1' })).toMatchObject({
        isError: true,
        text: '{"code":"AUDIT_UNAVAILABLE"}',
      });
      await expect(client.readResource({ uri: 'gatekeeper://manifest' })).rejects.toThrow('AUDIT_UNAVAILABLE');
    } finally {
      await admin('DROP TRIGGER test_drop_audit ON audit_events; DROP FUNCTION test_drop_audit()');
    }
    expect(await rowsOf(TENANT)).toEqual(before);
    // The head did not move past a row that is not there.
    expect(await check(TENANT)).toEqual({ ok: true, length: before.length });
  });

  it('does the same for a tenant that has no audit head, and for an unreachable database', async () => {
    const stranger = await clientAs({ ...principal('read:db'), tenantId: randomUUID() });
    expect(await call(stranger, 'db_list_schema')).toMatchObject({ text: '{"code":"AUDIT_UNAVAILABLE"}' });
    const down = new pg.Pool({ ...app(), port: 1 });
    const client = await clientAs(principal('read:db'), down);
    expect(await call(client, 'db_list_schema')).toMatchObject({ text: '{"code":"AUDIT_UNAVAILABLE"}' });
    await expect(writeAudit(down, key, event(TENANT))).rejects.toMatchObject({ code: 'AUDIT_UNAVAILABLE' });
    await down.end();
  });

  it('refuses a token holder when the bucket cannot be read', async () => {
    const { token } = await newToken(TENANT);
    const client = await clientAs((await authenticateToken(pools.app, token))!);
    await admin('REVOKE UPDATE ON rate_buckets FROM gatekeeper_app_rw');
    try {
      expect(await call(client, 'db_list_schema')).toMatchObject({ text: '{"code":"RATE_LIMIT_UNAVAILABLE"}' });
    } finally {
      await admin('GRANT UPDATE ON rate_buckets TO gatekeeper_app_rw');
    }
  });
});

describe('writes that share the transaction', () => {
  it('commits the write and its audit row together, or neither', async () => {
    const tenantId = await newTenant();
    await admin('CREATE TABLE test_writes (x int); GRANT SELECT, INSERT ON test_writes TO gatekeeper_app_rw');
    const write = (tenant: string) =>
      withClient(app(), (client) =>
        inTransaction(client, async () => {
          await client.query('INSERT INTO test_writes VALUES (1)');
          await appendAuditInTransaction(client, key, event(tenant));
        }),
      );
    const written = async () => (await admin('SELECT * FROM test_writes')).rowCount;
    await expect(write(randomUUID())).rejects.toThrow('no audit head');
    expect(await written()).toBe(0);
    await write(tenantId);
    expect([await written(), (await rowsOf(tenantId)).length]).toEqual([1, 1]);
    // A statement that failed and was swallowed must not look like a commit.
    await expect(
      withClient(app(), (client) => inTransaction(client, () => client.query('SELECT 1/0').catch(() => {}))),
    ).rejects.toThrow('rolled back');
    await admin('DROP TABLE test_writes');
  });
});

describe('mcp08_chain_detects_tamper', () => {
  it('appends 12 overlapping events from separate connections, with contiguous seq and unbroken links', async () => {
    const tenantId = await newTenant();
    const writers = Array.from({ length: 12 }, () => new pg.Client(app()));
    await Promise.all(writers.map((writer) => writer.connect()));
    try {
      const settled = await withClient(connection('gatekeeper_app'), async (gate) => {
        // Holding the head keeps every transaction open until all of them have started.
        await gate.query('BEGIN');
        await gate.query('SELECT 1 FROM tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE', [tenantId]);
        const all = Promise.allSettled(writers.map((writer) => appendAudit(writer, key, event(tenantId))));
        await expect
          .poll(async () => {
            const waiting = await admin<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`,
            );
            return waiting.rows[0]!.n;
          })
          .toBe(writers.length);
        await gate.query('COMMIT');
        return all;
      });
      expect(settled.map((result) => result.status)).toEqual(writers.map(() => 'fulfilled'));
    } finally {
      await Promise.all(writers.map((writer) => writer.end()));
    }
    const rows = await rowsOf(tenantId);
    expect(rows.map((row) => Number(row.seq))).toEqual(writers.map((_, i) => i + 1));
    for (const [i, row] of rows.entries()) expect(row.prev_hash).toEqual(rows[i - 1]?.row_hash ?? null);
    expect(await check(tenantId)).toEqual({ ok: true, length: writers.length });
  });

  it('fails verification for a change to any stored column, a removed row or a removed tail', async () => {
    const tenantId = await newTenant();
    const { id } = await newToken(tenantId);
    for (let n = 0; n < 3; n += 1) await writeAudit(pools.app, key, event(tenantId, { tokenId: id }));
    expect(await check(tenantId)).toEqual({ ok: true, length: 3 });

    await withClient(connection('gatekeeper_app'), async (owner) => {
      const tampered = async (sql: string) => {
        await owner.query('BEGIN');
        try {
          await owner.query('ALTER TABLE audit_events DISABLE TRIGGER USER');
          expect((await owner.query(sql, [tenantId])).rowCount, sql).toBeGreaterThan(0);
          return await verifyChain(owner, key, tenantId);
        } finally {
          await owner.query('ROLLBACK');
        }
      };
      for (const change of [
        'seq = 9',
        "trace_id = 'x'",
        "actor_id = 'x'",
        'token_id = NULL',
        "tool_name = 'x'",
        "args_hmac = decode(repeat('00', 32), 'hex')",
        'duration_ms = 4',
        "outcome = 'FORBIDDEN'",
        "risk_flags = ARRAY['x']",
        "prev_hash = decode(repeat('00', 32), 'hex')",
        "row_hash = decode(repeat('00', 32), 'hex')",
        "created_at = created_at + interval '1 microsecond'",
      ]) {
        const result = await tampered(`UPDATE audit_events SET ${change} WHERE tenant_id = $1 AND seq = 2`);
        expect(result.ok, change).toBe(false);
      }
      expect(await tampered('DELETE FROM audit_events WHERE tenant_id = $1 AND seq = 2')).toEqual({ ok: false, seq: 2 });
      expect(await tampered('DELETE FROM audit_events WHERE tenant_id = $1 AND seq = 3')).toEqual({ ok: false, seq: 3 });
    });
    expect(await check(tenantId)).toEqual({ ok: true, length: 3 });
    // Another key does not verify: the hashes are keyed.
    const other = await withClient(connection('gatekeeper_app'), (c) => verifyChain(c, randomBytes(32), tenantId));
    expect(other).toEqual({ ok: false, seq: 1 });
  });
});

describe('verifyChain and the head', () => {
  const chainOf = async (length: number) => {
    const tenantId = await newTenant();
    for (let n = 0; n < length; n += 1) await writeAudit(pools.app, key, event(tenantId));
    return tenantId;
  };

  it('fails for a row forged past the head with the gateway role', async () => {
    const tenantId = await chainOf(3);
    await withClient(app(), (gateway) =>
      gateway.query(
        `INSERT INTO audit_events
           (tenant_id, seq, trace_id, actor_id, tool_name, args_hmac, duration_ms, outcome, prev_hash, row_hash, created_at)
         SELECT tenant_id, 4, 'forged', 'forger', tool_name, args_hmac, 0, 'OK', row_hash,
                decode(repeat('00', 32), 'hex'), now()
           FROM audit_events WHERE tenant_id = $1 AND seq = 3`,
        [tenantId],
      ),
    );
    expect(await check(tenantId)).toEqual({ ok: false, seq: 4 });
  });

  it.each([
    ['rewound to 1', 'last_seq = 1, head_hash = (SELECT row_hash FROM audit_events WHERE tenant_id = $1 AND seq = 1)', 2],
    ['reset to 0', 'last_seq = 0, head_hash = NULL', 1],
  ])('fails for a head %s with rows beyond it', async (_label, change, seq) => {
    const tenantId = await chainOf(3);
    await withClient(app(), (gateway) =>
      gateway.query(`UPDATE tenant_audit_heads SET ${change} WHERE tenant_id = $1`, [tenantId]),
    );
    expect(await check(tenantId)).toEqual({ ok: false, seq });
  });

  it.each([
    ['last_seq advanced with head_hash kept', 'last_seq = 4', 4],
    ['head_hash altered with the count unchanged', "head_hash = decode(repeat('00', 32), 'hex')", 4],
  ])('fails for %s', async (_label, change, seq) => {
    const tenantId = await chainOf(3);
    await admin(`UPDATE tenant_audit_heads SET ${change} WHERE tenant_id = $1`, [tenantId]);
    expect(await check(tenantId)).toEqual({ ok: false, seq });
  });

  it('tells a date before year 1 from the same date after it', async () => {
    const tenantId = await chainOf(3);
    await admin('ALTER TABLE audit_events DISABLE TRIGGER audit_events_no_update_delete');
    try {
      // The same month, day and time of day, with the same year number, but BC.
      const moved = await admin(
        `UPDATE audit_events
            SET created_at = ((created_at AT TIME ZONE 'UTC')::text || ' BC')::timestamp AT TIME ZONE 'UTC'
          WHERE tenant_id = $1 AND seq = 2`,
        [tenantId],
      );
      expect(moved.rowCount).toBe(1);
    } finally {
      await admin('ALTER TABLE audit_events ENABLE TRIGGER audit_events_no_update_delete');
    }
    expect(await check(tenantId)).toEqual({ ok: false, seq: 2 });
  });

  it('is not tripped by an append that commits while it runs', async () => {
    const tenantId = await chainOf(2);
    const result = await withClient(connection('gatekeeper_app'), (client) => {
      // An append lands after every statement the verifier sends.
      const interleaved = {
        query: async (text: string, values: unknown[]) => {
          const answer = await client.query(text, values);
          await writeAudit(pools.app, key, event(tenantId));
          return answer;
        },
      } as unknown as pg.ClientBase;
      return verifyChain(interleaved, key, tenantId);
    });
    expect(result).toEqual({ ok: true, length: 2 });
    expect(await check(tenantId)).toEqual({ ok: true, length: 3 });
  });

  it('accepts a tenant with no rows', async () => {
    expect(await check(await newTenant())).toEqual({ ok: true, length: 0 });
  });
});

describe('gatekeeper://audit/recent', () => {
  const read = async (client: Client) => {
    const result = await client.readResource({ uri: 'gatekeeper://audit/recent' });
    return (JSON.parse((result.contents[0] as { text: string }).text) as { rows: Record<string, unknown>[] }).rows;
  };

  it('returns the last 50 rows of the caller tenant only, without the token id', async () => {
    const tenantId = await newTenant();
    const otherId = await newTenant();
    for (let n = 0; n < 55; n += 1) await writeAudit(pools.app, key, event(tenantId, { actorId: 'mine' }));
    await writeAudit(pools.app, key, event(otherId, { actorId: 'theirs' }));

    const client = await clientAs({ ...principal('read:audit'), tenantId });
    const rows = await read(client);
    expect(rows.map((row) => row['seq'])).toEqual(Array.from({ length: 50 }, (_, i) => i + 6));
    expect(new Set(rows.map((row) => row['actorId']))).toEqual(new Set(['mine']));
    expect(Object.keys(rows[0]!).sort()).toEqual(
      ['actorId', 'argsHmac', 'durationMs', 'outcome', 'prevHash', 'riskFlags', 'rowHash', 'seq', 'toolName', 'traceId'],
    );
    // The read itself is audited, after the rows were taken.
    expect(await lastRow(tenantId)).toMatchObject({ seq: '56', tool_name: 'gatekeeper://audit/recent', outcome: 'OK' });
    const theirs = await read(await clientAs({ ...principal('read:audit'), tenantId: otherId }));
    expect(theirs.map((row) => row['actorId'])).toEqual(['theirs']);
  });

  it('needs read:audit, and is never cached', async () => {
    for (const scope of ['read:db', 'read:task', 'write:task'] as const) {
      await expect(read(await clientFor(scope))).rejects.toThrow('FORBIDDEN');
    }
    const handler = createHttpHandler(
      { analytics: pools.analytics, app: pools.app, auditKey: key, logger },
      { authenticate: async () => principal('read:audit') },
    );
    const uri = 'gatekeeper://audit/recent';
    const response = await handler.fetch(
      new Request('http://gateway.invalid/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'resources/read',
          'Mcp-Name': uri,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'resources/read',
          params: {
            uri,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      }),
    );
    const { result } = (await response.json()) as { result: { ttlMs: number; cacheScope: string } };
    expect([result.ttlMs, result.cacheScope]).toEqual([0, 'private']);
  });
});

describe('mcp01_no_secrets_in_logs', () => {
  it('keeps a planted token, secret and PII value out of stderr, errors and audit rows', async () => {
    const tenantId = await newTenant();
    const { token } = await newToken(tenantId);
    const secret = `s3cr3t-${randomBytes(12).toString('hex')}`;
    const pii = `jane.doe.${randomBytes(6).toString('hex')}@example.test`;
    const planted = [token, secret, pii, key.toString('hex')];

    const stderr: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => (stderr.push(String(chunk)), true));
    const answers: string[] = [];
    try {
      const who = (await authenticateToken(pools.app, token))!;
      const client = await clientAs(who);
      for (const value of [token, secret, pii]) {
        // Each fails in the engine or the guard, whose own message quotes the value.
        for (const args of [
          { sql: 'SELECT name FROM customers WHERE id = $1::int4', params: [value] },
          { sql: `SELECT '${value}'::regclass` },
        ]) {
          const outcome = await call(client, 'db_query_readonly', args);
          expect(outcome.isError).toBe(true);
          answers.push(outcome.text);
        }
      }
      // An audit failure whose database message quotes what was in the row.
      await admin(`CREATE FUNCTION test_leak() RETURNS trigger LANGUAGE plpgsql AS
                     $$ BEGIN RAISE EXCEPTION 'leak ${secret} ${pii}'; END $$;
                   CREATE TRIGGER test_leak BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_leak()`);
      try {
        const outcome = await call(client, 'db_query_readonly', { sql: 'SELECT 1', params: [] });
        answers.push(outcome.text);
      } finally {
        await admin('DROP TRIGGER test_leak ON audit_events; DROP FUNCTION test_leak()');
      }
    } finally {
      spy.mockRestore();
    }
    const logged = stderr.join('');
    expect(logged).toContain('query failed');
    expect(logged).toContain('audit unavailable');
    const rows = await admin<{ row: string }>('SELECT a::text AS row FROM audit_events a WHERE tenant_id = $1', [tenantId]);
    expect(rows.rows).toHaveLength(6);
    for (const value of planted) {
      expect(logged).not.toContain(value);
      expect(answers.join('')).not.toContain(value);
      expect(rows.rows.map((r) => r.row).join('')).not.toContain(value);
      expect(rows.rows.map((r) => r.row).join('')).not.toContain(Buffer.from(value).toString('hex'));
    }
  });
});
