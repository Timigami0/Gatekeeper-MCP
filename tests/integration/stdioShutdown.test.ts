/** The stdio program ending with calls in flight: every call keeps its audit row. */
import { spawn } from 'node:child_process';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TENANT, gatewayEnv } from './gateway.js';
import { connection, ROOT } from './helpers.js';
import { admin } from './security.js';
import { startGateway, taskArgs, waitForBlocked, type Gateway } from './tasks.js';

let gateway: Gateway;

beforeAll(async () => {
  gateway = await startGateway();
});

afterAll(async () => {
  await gateway?.stop();
});

const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
const line = (id: number, method: string, params: Record<string, unknown>) =>
  `${JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } })}\n`;
const tool = (id: number, name: string, args: Record<string, unknown> = {}) =>
  line(id, 'tools/call', { name, arguments: args });

/** One of each way a call is audited, with the row it must leave. */
const KINDS: [(id: number) => string, [string, string]][] = [
  [(id) => tool(id, 'db_list_schema'), ['db_list_schema', 'OK']],
  [(id) => tool(id, 'db_query_readonly', { sql: 'SELECT 1 AS one' }), ['db_query_readonly', 'OK']],
  [(id) => tool(id, 'task_enqueue', taskArgs()), ['task_enqueue', 'OK']],
  [(id) => line(id, 'resources/read', { uri: 'gatekeeper://manifest' }), ['gatekeeper://manifest', 'OK']],
  [(id) => tool(id, 'db_list_schema', { extra: true }), ['db_list_schema', 'INVALID_ARGUMENTS']],
  [(id) => tool(id, 'no_such_tool'), ['tools/call', 'MALFORMED_CALL']],
];
/** More than the 10 connections of the app pool, so that some rows wait for one. */
const calls = (rounds: number) => {
  const all = Array.from({ length: rounds }, () => KINDS).flat();
  return { input: all.map(([send], index) => send(index + 1)).join(''), expected: all.map(([, row]) => row).sort() };
};

const head = async () =>
  (await admin<{ n: string }>('SELECT coalesce(max(seq), 0)::text AS n FROM audit_events WHERE tenant_id = $1', [TENANT]))
    .rows[0]!.n;
const since = async (seq: string) =>
  (
    await admin<{ tool_name: string; outcome: string }>(
      'SELECT tool_name, outcome FROM audit_events WHERE tenant_id = $1 AND seq > $2',
      [TENANT, seq],
    )
  ).rows
    .map((row): [string, string] => [row.tool_name, row.outcome])
    .sort();

function stdio(extra: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/transports/stdio.ts'], {
    cwd: ROOT,
    env: { PATH: process.env['PATH'] ?? '', ...gateway.env, GATEKEEPER_STDIO_SCOPES: gatewayEnv('read:db,write:task').GATEKEEPER_STDIO_SCOPES!, ...extra },
    // A hung program is killed, which the exit assertions then report.
    timeout: 25_000,
    killSignal: 'SIGKILL',
  });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
    child.on('close', (code, signal) => resolve([code, signal])),
  );
  return { child, closed, stderr: () => stderr };
}

/** Holds the audit head, so that no row can be written until it is released. */
async function holdHead() {
  const holder = new pg.Client(connection('gatekeeper_app'));
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE', [TENANT]);
  return async () => {
    await holder.query('COMMIT');
    await holder.end();
  };
}

describe('stdio shutdown', () => {
  it('writes one audit row per call when input ends at once', { timeout: 40_000 }, async () => {
    const start = await head();
    const { input, expected } = calls(7);
    const { child, closed, stderr } = stdio();
    child.stdin.end(input);
    expect(await closed, stderr()).toEqual([0, null]);
    expect(await since(start), stderr()).toEqual(expected);
    expect(stderr()).not.toContain('audit unavailable');
    expect(await gateway.chain()).toMatchObject({ ok: true });
  });

  it('writes the rows of the calls in flight on SIGTERM, with input still open', { timeout: 40_000 }, async () => {
    const start = await head();
    const { input, expected } = calls(3);
    const release = await holdHead();
    const { child, closed, stderr } = stdio();
    try {
      child.stdin.write(input);
      await waitForBlocked('gatekeeper_app_rw', 10);
      child.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      await release();
    }
    expect(await closed, stderr()).toEqual([0, null]);
    expect(await since(start), stderr()).toEqual(expected);
  });

  it('gives up on a database that stops answering, and exits', { timeout: 40_000 }, async () => {
    // Between the program and the app database. Once frozen it passes nothing on.
    let frozen = false;
    const sockets: Socket[] = [];
    const target = new URL(gateway.env['APP_DATABASE_URL']!);
    const port = Number(target.port);
    const proxy = createServer((client) => {
      const server = connect(port, target.hostname);
      sockets.push(client, server);
      client.on('data', (chunk) => void (frozen || server.write(chunk)));
      server.on('data', (chunk) => void (frozen || client.write(chunk)));
      client.on('error', () => undefined);
      server.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    target.port = String((proxy.address() as AddressInfo).port);
    const { child, closed, stderr } = stdio({ APP_DATABASE_URL: target.href });
    try {
      const start = await head();
      child.stdin.write(tool(1, 'db_list_schema'));
      await expect.poll(async () => (await since(start)).length, { timeout: 15_000 }).toBe(1);
      // The connection is now idle in the pool, and the next call is sent on it.
      frozen = true;
      child.stdin.end(tool(2, 'db_list_schema'));
      expect(await closed, stderr()).toEqual([1, null]);
      expect(stderr()).toContain('shutdown timed out');
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
    }
  });
});
