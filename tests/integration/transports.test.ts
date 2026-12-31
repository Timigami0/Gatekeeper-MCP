import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createPools, type Pools } from '../../src/db/pools.js';
import { createLogger } from '../../src/log/logger.js';
import { buildServer } from '../../src/server.js';
import { createHttpHandler, type HttpOptions } from '../../src/transports/http.js';
import { PINNED, call, connect, principal } from './client.js';
import { gatewayEnv, prepareDatabase } from './gateway.js';
import { ROOT, resetCluster } from './helpers.js';

const VERSION = '2026-07-28';
const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
const rpc = (id: number, method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id,
  method,
  params: { ...params, _meta: ENVELOPE },
});
const tool = (id: number, name: string, args: Record<string, unknown>) =>
  rpc(id, 'tools/call', { name, arguments: args });
const initialize = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'old', version: '1' } },
});

let pools: Pools;
let env: Record<string, string>;
let auditKey: Buffer;
const logger = createLogger(() => {});

beforeAll(async () => {
  await prepareDatabase();
  env = gatewayEnv();
  const config = loadConfig(env);
  auditKey = config.auditHmacKey;
  pools = createPools(config, logger);
});

afterAll(async () => {
  await pools?.end();
  await resetCluster();
});

const handlerWith = (options: HttpOptions) => createHttpHandler({ analytics: pools.analytics, app: pools.app, auditKey, logger }, options);
const signedIn: HttpOptions = { authenticate: async () => principal('read:db') };

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('http://gateway.invalid/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
const headersFor = (method: string, name?: string) => ({
  'MCP-Protocol-Version': VERSION,
  'Mcp-Method': method,
  ...(name === undefined ? {} : { 'Mcp-Name': name }),
});
const listTools = () => post(rpc(1, 'tools/list'), headersFor('tools/list'));
const answer = async (response: Response) =>
  [response.status, ((await response.json()) as { error?: { code: number } }).error?.code] as const;

describe('Streamable HTTP', () => {
  it('denies every request by default: there is no authentication yet', async () => {
    let built = 0;
    const handler = handlerWith({ build: (...args) => ((built += 1), buildServer(...args)) });
    for (const request of [
      listTools(),
      post(initialize(1)),
      post('not json'),
      post(rpc(1, 'tools/list'), { ...headersFor('tools/list'), authorization: 'Bearer anything' }),
      new Request('http://gateway.invalid/mcp'),
      new Request('http://gateway.invalid/mcp', { method: 'DELETE' }),
    ]) {
      const response = await handler.fetch(request);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code: 'UNAUTHORIZED' });
    }
    expect(built).toBe(0);
    await expect(connect(handler)).rejects.toThrow();
  });

  it('denies when the authenticator throws', async () => {
    const handler = handlerWith({
      authenticate: async () => {
        throw new Error('token store down');
      },
    });
    const response = await handler.fetch(listTools());
    expect([response.status, await response.text()]).toEqual([401, '{"code":"UNAUTHORIZED"}']);
  });

  it('builds a fresh server for every request, for the principal of that request', async () => {
    const built: unknown[] = [];
    const scopes = ['read:db', 'write:task'] as const;
    let requests = 0;
    const handler = handlerWith({
      authenticate: async () => principal(scopes[requests++ % 2]!),
      build: (deps, who) => {
        const server = buildServer(deps, who);
        built.push(server);
        return server;
      },
    });
    const request = () =>
      handler.fetch(
        post(tool(1, 'db_query_readonly', { sql: 'SELECT 1 AS one' }), headersFor('tools/call', 'db_query_readonly')),
      );
    const texts: string[] = [];
    for (let n = 0; n < 4; n += 1) texts.push(await (await request()).text());
    expect(new Set(built).size).toBe(4);
    expect(texts.map((text) => text.includes('FORBIDDEN'))).toEqual([false, true, false, true]);
  });

  it('works with StreamableHTTPClientTransport', async () => {
    const client = await connect(handlerWith(signedIn));
    expect(client.getNegotiatedProtocolVersion()).toBe(VERSION);
    expect((await call(client, 'db_query_readonly', { sql: 'SELECT 1 AS one' })).body['rows']).toEqual([{ one: 1 }]);
    await client.close();
  });

  it('mcp10_resources_ttl0_private on the wire', async () => {
    const response = await handlerWith(signedIn).fetch(
      post(rpc(1, 'resources/read', { uri: 'gatekeeper://manifest' }), headersFor('resources/read', 'gatekeeper://manifest')),
    );
    const { result } = (await response.json()) as { result: { ttlMs: number; cacheScope: string } };
    expect([result.ttlMs, result.cacheScope]).toEqual([0, 'private']);
  });

  it('refuses the legacy handshake and other legacy traffic', async () => {
    let built = 0;
    const handler = handlerWith({ ...signedIn, build: (...args) => ((built += 1), buildServer(...args)) });
    expect(await answer(await handler.fetch(post(initialize(1))))).toEqual([400, -32022]);
    expect((await handler.fetch(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))).status).toBe(400);
    expect((await handler.fetch(new Request('http://gateway.invalid/mcp'))).status).toBe(405);
    expect(built).toBe(0);

    const legacy = new Client({ name: 'old', version: '1' });
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const transport = new StreamableHTTPClientTransport(new URL('http://gateway.invalid/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    await expect(legacy.connect(transport)).rejects.toThrow();
  });

  it('enforces the three request headers against the body', async () => {
    const handler = handlerWith(signedIn);
    const body = tool(1, 'db_list_schema', {});
    const good = headersFor('tools/call', 'db_list_schema');
    expect((await handler.fetch(post(body, good))).status).toBe(200);
    // Header names are matched without regard to case.
    const lower = Object.fromEntries(Object.entries(good).map(([key, value]) => [key.toLowerCase(), value]));
    expect((await handler.fetch(post(body, lower))).status).toBe(200);
    for (const [header, wrong] of [
      ['MCP-Protocol-Version', '2025-11-25'],
      ['Mcp-Method', 'tools/list'],
      // Values are compared exactly.
      ['Mcp-Method', 'Tools/Call'],
      ['Mcp-Name', 'db_query_readonly'],
    ] as const) {
      expect(await answer(await handler.fetch(post(body, { ...good, [header]: wrong }))), `${header}: ${wrong}`).toEqual([400, -32020]);
    }
    for (const header of Object.keys(good)) {
      const missing: Record<string, string> = { ...good };
      delete missing[header];
      expect(await answer(await handler.fetch(post(body, missing))), `no ${header}`).toEqual([400, -32020]);
    }
  });

  it('caps the request body at 32 KB, through fetch and through node:http', async () => {
    const handler = handlerWith(signedIn);
    const big = tool(1, 'db_query_readonly', { sql: 'x'.repeat(33_000) });
    const headers = headersFor('tools/call', 'db_query_readonly');
    expect((await handler.fetch(post(big, headers))).status).toBe(413);

    // The only socket in this card is this test's own.
    const server = createServer((req, res) => void handler.node(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      const send = async (request: Request) =>
        fetch(url, { method: 'POST', headers: request.headers, body: await request.text() });
      expect((await send(post(big, headers))).status).toBe(413);
      expect((await send(listTools())).status).toBe(200);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

const STDIO = ['--import', 'tsx', 'src/transports/stdio.ts'];

/** Runs the real stdio entry and returns the raw bytes of both streams. */
async function rawStdio(
  messages: (object | string)[],
  { expected, extraEnv = {}, preload }: { expected: number; extraEnv?: Record<string, string>; preload?: string },
) {
  const args = preload === undefined ? STDIO : ['--import', preload, ...STDIO];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { PATH: process.env['PATH'], ...env, ...extraEnv },
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  child.stdin.on('error', () => {});
  for (const message of messages) {
    child.stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
    // The opening exchange is answered before the next message is read.
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  const lines = () => Buffer.concat(out).toString('utf8').split('\n').length - 1;
  await expect.poll(lines, { timeout: 15_000 }).toBeGreaterThanOrEqual(expected);
  if (preload !== undefined) await new Promise((resolve) => setTimeout(resolve, 1500));
  child.stdin.end();
  const status = await closed;
  return { status, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') };
}

/** Every byte of stdout must belong to a newline-terminated JSON-RPC 2.0 message. */
function framed(stdout: Buffer): { id?: number; result?: Record<string, unknown>; error?: { code: number } }[] {
  if (stdout.length === 0) return [];
  const text = new TextDecoder('utf-8', { fatal: true }).decode(stdout);
  expect(text.endsWith('\n')).toBe(true);
  return text
    .slice(0, -1)
    .split('\n')
    .map((line) => {
      const message = JSON.parse(line) as { jsonrpc?: string };
      expect(message.jsonrpc, line).toBe('2.0');
      return message as { id?: number };
    });
}

describe('stdio', () => {
  it('writes only JSON-RPC to stdout, on legacy, error and success paths', { timeout: 40_000 }, async () => {
    const { status, stdout, stderr } = await rawStdio(
      [
        initialize(1),
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        'this is not json',
        '{"jsonrpc":"2.0"}',
        rpc(3, 'server/discover'),
        rpc(4, 'tools/list'),
        initialize(5),
        { jsonrpc: '2.0', id: 6, method: 'tools/list' },
        tool(7, 'db_query_readonly', { sql: 'SELECT 1 AS one' }),
        tool(8, 'db_query_readonly', { sql: 'SELECT * FROM pg_class' }),
        tool(9, 'db_query_readonly', { sql: 'SELECT name::int4 FROM customers' }),
        tool(10, 'db_query_readonly', { sql: 'SELECT 1', extra: true }),
        tool(11, 'no_such_tool', {}),
        rpc(12, 'no/such/method'),
      ],
      { expected: 12, preload: './tests/fixtures/strayWrite.mjs' },
    );
    const messages = framed(stdout);
    const byId = new Map(messages.map((message) => [message.id, message]));
    // Legacy handshakes, before and after the connection is modern.
    for (const id of [1, 2, 5]) expect(byId.get(id)?.error?.code, `id ${id}`).toBe(-32022);
    expect(byId.get(6)?.error?.code).toBe(-32602);
    expect(byId.get(3)?.result?.['supportedVersions']).toEqual([VERSION]);
    expect(JSON.stringify(byId.get(7))).toContain('\\"rows\\":[{\\"one\\":1}]');
    expect(JSON.stringify(byId.get(8))).toContain('SQL_GUARD_REJECTED');
    expect(JSON.stringify(byId.get(9))).toContain('QUERY_FAILED');
    expect(byId.get(12)?.error?.code).toBe(-32601);
    // The stray writes happened, and went to stderr.
    expect(stderr).toContain('STRAY-CONSOLE-LOG');
    expect(stderr).toContain('STRAY-STDOUT-WRITE');
    expect(status).toBe(0);
  });

  it('keeps stdout clean when a message is over the size limit', { timeout: 40_000 }, async () => {
    const { stdout, stderr } = await rawStdio(['x'.repeat(70_000)], { expected: 0 });
    expect(framed(stdout)).toEqual([]);
    expect(stderr).toContain('stdio transport error');
    expect(stderr).not.toContain('xxxxxxxx');
  });

  it.each([
    ['no identity', { GATEKEEPER_STDIO_TENANT_ID: '' }],
    ['an unknown scope', { GATEKEEPER_STDIO_SCOPES: 'root' }],
    ['no database settings outside development', { NODE_ENV: '', APP_DATABASE_URL: '' }],
  ])('refuses to start with %s, writing nothing to stdout', { timeout: 40_000 }, async (_label, extraEnv) => {
    const { status, stdout, stderr } = await rawStdio([], { expected: 0, extraEnv });
    expect([status, stdout.length]).toEqual([1, 0]);
    expect(stderr).toContain('stdio start failed');
  });

  it('serves a 2026-07-28 client and refuses a legacy one', { timeout: 40_000 }, async () => {
    const transport = () =>
      new StdioClientTransport({ command: process.execPath, args: STDIO, cwd: ROOT, env, stderr: 'ignore' });
    const modern = new Client({ name: 'new', version: '1' }, PINNED);
    await modern.connect(transport());
    expect((await call(modern, 'db_query_readonly', { sql: 'SELECT 2 AS two' })).body['rows']).toEqual([{ two: 2 }]);
    await modern.close();

    const legacy = new Client({ name: 'old', version: '1' });
    await expect(legacy.connect(transport())).rejects.toThrow('Unsupported protocol version');
    await legacy.close();
  });
});

describe('Inspector CLI smoke over stdio', () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'gk-inspector-'));
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  const inspect = (era: string, ...method: string[]) =>
    spawnSync(
      join(ROOT, 'node_modules/.bin/mcp-inspector'),
      [
        '--cli', '--protocol-era', era, ...method,
        ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
        '--', process.execPath, ...STDIO,
      ],
      // Its own home, so that it reads and writes no catalog of the developer's.
      { cwd: ROOT, encoding: 'utf8', timeout: 90_000, env: { PATH: process.env['PATH'], HOME: home } },
    );

  it('lists and calls tools in the modern era', { timeout: 200_000 }, () => {
    const listed = inspect('modern', '--method', 'tools/list');
    expect(listed.status, listed.stderr).toBe(0);
    expect((JSON.parse(listed.stdout) as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual([
      'db_list_schema',
      'db_query_readonly',
      'task_enqueue',
      'task_get_status',
      'task_request_action',
    ]);
    const called = inspect('modern', '--method', 'tools/call', '--tool-name', 'db_query_readonly', '--tool-arg', 'sql=SELECT 3 AS three');
    expect(called.status, called.stderr).toBe(0);
    expect(called.stdout).toContain('\\"three\\":3');
  });

  it('is refused in the legacy era, which is its default', { timeout: 100_000 }, () => {
    const listed = inspect('legacy', '--method', 'tools/list');
    expect(listed.status).not.toBe(0);
    expect(listed.stdout + listed.stderr).toContain('Unsupported protocol version');
  });
});
