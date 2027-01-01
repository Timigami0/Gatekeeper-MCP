/** The HTTP transport over real sockets: real tokens, real PostgreSQL, ephemeral ports. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, loadHttpConfig, type Config } from '../../src/config/env.js';
import { createPools, type Pools } from '../../src/db/pools.js';
import { createDropCounter } from '../../src/log/dropCounter.js';
import { createLogger } from '../../src/log/logger.js';
import type { ServerDeps } from '../../src/server.js';
import {
  HEADERS_TIMEOUT_MS,
  KEEP_ALIVE_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  startHttpServer,
  type HttpOptions,
  type HttpServer,
} from '../../src/transports/http.js';
import { PINNED, call } from './client.js';
import { TENANT, gatewayEnv, prepareDatabase } from './gateway.js';
import { ROOT, resetCluster } from './helpers.js';
import { admin, app, newTenant, newToken } from './security.js';
import { failingAudit, newTask, newTicket, statusAction, taskArgs, type Agent } from './tasks.js';

const VERSION = '2026-07-28';

let env: Record<string, string>;
let config: Config;
let pools: Pools;
let inboxDir: string;
const logs: string[] = [];
const logger = createLogger((line) => void logs.push(line));
const running: HttpServer[] = [];
const clients: Client[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

beforeAll(async () => {
  await prepareDatabase();
  env = gatewayEnv();
  config = loadConfig(env);
  pools = createPools(config, logger);
  inboxDir = mkdtempSync(join(tmpdir(), 'gk-http-inbox-'));
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(running.splice(0).map((server) => server.close(500)));
  for (const child of children.splice(0)) child.kill('SIGKILL');
  logs.length = 0;
});

afterAll(async () => {
  await pools?.end();
  if (inboxDir !== undefined) rmSync(inboxDir, { recursive: true, force: true });
  await resetCluster();
});

const deps = (extra: Partial<ServerDeps> = {}): ServerDeps => ({
  analytics: pools.analytics,
  app: pools.app,
  auditKey: config.auditHmacKey,
  inboxDir,
  logger,
  ...extra,
});

/** A gateway on an ephemeral port, closed after the test. */
async function start(options: HttpOptions = {}, extra: Partial<ServerDeps> = {}): Promise<HttpServer> {
  const server = await startHttpServer(deps(extra), loadHttpConfig({ GATEKEEPER_HTTP_PORT: '0' }), options);
  running.push(server);
  return server;
}

/** The app pool, counting the api_tokens lookups that reach it. */
function countingLookups() {
  const seen = { lookups: 0 };
  const counted = new Proxy(pools.app, {
    get(target, property) {
      if (property === 'query') {
        return (text: string, values: unknown[]) => {
          if (text.includes('api_tokens')) seen.lookups += 1;
          return target.query(text, values);
        };
      }
      const value = Reflect.get(target, property) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { seen, app: counted };
}

interface Raw {
  readonly status: number;
  readonly text: string;
}

interface RawOptions {
  readonly method?: string;
  readonly path?: string;
  readonly headers?: OutgoingHttpHeaders;
  readonly body?: string;
  readonly chunked?: boolean;
}

function raw(port: number, { method = 'POST', path = '/mcp', headers = {}, body = '', chunked = false }: RawOptions): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode!, text }));
    });
    // The server may answer and close before the body has gone out.
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') reject(error);
    });
    if (chunked) {
      req.flushHeaders();
      for (let at = 0; at < body.length; at += 4096) req.write(body.slice(at, at + 4096));
      req.end();
    } else req.end(body);
  });
}

const envelope = {
  'io.modelcontextprotocol/protocolVersion': VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

/** A well-formed request: its body and the headers that mirror it. */
function mcp(token: string | undefined, method: string, params: Record<string, unknown> = {}): RawOptions {
  const name = (params['name'] ?? params['uri']) as string | undefined;
  return {
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': VERSION,
      'Mcp-Method': method,
      ...(name === undefined ? {} : { 'Mcp-Name': name }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: envelope } }),
  };
}
const toolCall = (token: string | undefined, name: string, args: unknown = {}) =>
  mcp(token, 'tools/call', { name, arguments: args });
const withHeaders = (options: RawOptions, headers: OutgoingHttpHeaders): RawOptions => ({
  ...options,
  headers: { ...options.headers, ...headers },
});

async function connectHttp(port: number, token: string): Promise<Client> {
  const client = new Client({ name: 'http', version: '1' }, PINNED);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(client);
  return client;
}

const counts = async () =>
  (
    await admin<{ audit: number; buckets: number }>(
      'SELECT (SELECT count(*) FROM audit_events)::int AS audit, (SELECT count(*) FROM rate_buckets)::int AS buckets',
    )
  ).rows[0]!;
const rowsOf = async (tokenId: string) =>
  (await admin<{ tool_name: string; outcome: string }>(
    'SELECT tool_name, outcome FROM audit_events WHERE token_id = $1 ORDER BY seq',
    [tokenId],
  )).rows;
const left = async (tokenId: string) =>
  (await admin<{ tokens: number }>('SELECT tokens FROM rate_buckets WHERE token_id = $1', [tokenId])).rows[0]?.tokens;

const summaries = () =>
  logs
    .map((line) => JSON.parse(line) as { msg: string; data?: { dropped?: Record<string, number> } })
    .filter((entry) => entry.msg === 'dropped requests summary')
    .map((entry) => entry.data!.dropped);

describe('authentication', () => {
  it('mcp07_missing_or_invalid_bearer_401 and mcp01_expired_or_revoked_token_401, with no row written', async () => {
    const { port } = await start();
    const good = await newToken(TENANT);
    const expired = await newToken(TENANT, { expiresIn: '-1 second' });
    const revoked = await newToken(TENANT, { revoked: true });
    const before = await counts();
    const list = (authorization?: string) =>
      raw(port, withHeaders(mcp(undefined, 'tools/list'), authorization === undefined ? {} : { authorization }));
    for (const authorization of [
      undefined,
      '',
      'Bearer',
      'Bearer short',
      `Basic ${good.token}`,
      good.token,
      `Bearer ${randomBytes(32).toString('base64url')}`,
      `Bearer ${expired.token}`,
      `Bearer ${revoked.token}`,
      `Bearer ${good.token}, Bearer ${good.token}`,
    ]) {
      const answer = await list(authorization);
      expect([answer.status, answer.text], String(authorization)).toEqual([401, '{"code":"UNAUTHORIZED"}']);
    }
    // Sent as two header lines, of which node:http would keep only the first.
    const twice = await raw(port, {
      ...mcp(undefined, 'tools/list'),
      headers: [
        'host', `127.0.0.1:${port}`, 'content-type', 'application/json',
        'authorization', `Bearer ${good.token}`, 'authorization', 'Bearer other',
      ] as unknown as OutgoingHttpHeaders,
    });
    expect(twice.status).toBe(401);
    for (const method of ['GET', 'DELETE']) expect((await raw(port, { method })).status).toBe(401);
    expect(await counts()).toEqual(before);
    expect((await list(`Bearer ${good.token}`)).status).toBe(200);
  });

  it('refuses when the token lookup fails', async () => {
    const down = new pg.Pool({ ...app(), port: 1 });
    try {
      const { port } = await start({}, { app: down });
      const { token } = await newToken(TENANT);
      expect((await raw(port, toolCall(token, 'db_list_schema'))).status).toBe(401);
      expect(logs.join('')).toContain('authentication unavailable');
      expect(logs.join('')).not.toContain(token);
    } finally {
      await down.end();
    }
  });
});

describe('floods', () => {
  it('mcp08_flood_zero_db_rows_drop_summary', async () => {
    const counted = countingLookups();
    const server = await start({}, { app: counted.app });
    const before = await counts();
    const statuses: number[] = [];
    const bad: string[] = [];
    for (let n = 0; n < 200; n += 1) {
      const token = randomBytes(32).toString('base64url');
      bad.push(token);
      // A new forwarded address each time: it must not make a new caller.
      const request = withHeaders(toolCall(token, 'db_list_schema'), {
        'x-forwarded-for': `10.0.${n}.1`,
        forwarded: `for=10.1.${n}.1`,
        'x-real-ip': `10.2.${n}.1`,
      });
      statuses.push((await raw(server.port, request)).status);
    }
    expect(statuses.filter((status) => status === 401)).toHaveLength(60);
    expect(statuses.slice(60).every((status) => status === 429)).toBe(true);
    expect(counted.seen.lookups).toBe(60);
    expect(await counts()).toEqual(before);
    await server.close();
    expect(summaries()).toEqual([{ unauthorized: 60, shed: 140 }]);
    // Sampled: five lines of each kind, and nothing from the requests.
    expect(logs.filter((line) => line.includes('request dropped'))).toHaveLength(10);
    const text = logs.join('');
    for (const secret of [...bad, '127.0.0.1', '10.0.']) expect(text).not.toContain(secret);
  });

  it('writes a summary once per period while the server runs', async () => {
    const drops = createDropCounter(logger, 100);
    const { port } = await start({ drops });
    await raw(port, mcp(undefined, 'tools/list'));
    await expect.poll(summaries).toEqual([{ unauthorized: 1 }]);
  });

  it('counts requests that are not HTTP, without a row', async () => {
    const server = await start();
    const before = await counts();
    const answer = await new Promise<string>((resolve) => {
      const socket = tcpConnect(server.port, '127.0.0.1', () => socket.write('NOT HTTP AT ALL\r\n\r\n'));
      let text = '';
      socket.on('data', (chunk) => (text += String(chunk)));
      socket.on('close', () => resolve(text));
    });
    expect(answer).toContain('400 Bad Request');
    expect(await counts()).toEqual(before);
    await server.close();
    expect(summaries()).toEqual([{ malformed: 1 }]);
  });
});

describe('before authentication', () => {
  it('host_origin_and_body_cap_rejected: Host and Origin', async () => {
    const counted = countingLookups();
    const { port } = await start({}, { app: counted.app });
    const { token } = await newToken(TENANT);
    const request = mcp(token, 'tools/list');
    for (const host of [
      'evil.example',
      `evil.example:${port}`,
      'localhost.evil.example',
      '127.0.0.1.evil.example',
      'evil@127.0.0.1',
      '127.0.0.1/evil',
      '0.0.0.0',
    ]) {
      const answer = await raw(port, withHeaders(request, { host }));
      expect([answer.status, answer.text], host).toEqual([403, '{"code":"FORBIDDEN_HOST"}']);
    }
    // HTTP/1.0 is the one way to send no Host at all.
    const bare = await new Promise<string>((resolve) => {
      const socket = tcpConnect(port, '127.0.0.1', () => socket.write('POST /mcp HTTP/1.0\r\nContent-Length: 0\r\n\r\n'));
      let text = '';
      socket.on('data', (chunk) => (text += String(chunk)));
      socket.on('close', () => resolve(text));
    });
    expect(bare).toContain('FORBIDDEN_HOST');
    for (const origin of ['http://evil.example', 'null', '', 'http://localhost.evil.example', 'file://', 'localhost']) {
      const answer = await raw(port, withHeaders(request, { origin }));
      expect([answer.status, answer.text], origin).toEqual([403, '{"code":"FORBIDDEN_ORIGIN"}']);
    }
    // A second line, which node:http would hide behind the first.
    for (const [name, first, second, code] of [
      ['host', 'localhost', 'evil.example', 'FORBIDDEN_HOST'],
      ['origin', 'http://localhost', 'http://evil.example', 'FORBIDDEN_ORIGIN'],
    ] as const) {
      const lines = [...(name === 'host' ? [] : ['host', 'localhost']), name, first, name, second];
      const answer = await raw(port, { ...request, headers: lines as unknown as OutgoingHttpHeaders });
      expect([answer.status, answer.text], name).toEqual([403, `{"code":"${code}"}`]);
    }
    expect(counted.seen.lookups).toBe(0);
    for (const headers of [{ host: 'localhost' }, { host: `[::1]:${port}` }, { origin: 'http://localhost:5173' }]) {
      expect((await raw(port, withHeaders(request, headers))).status, JSON.stringify(headers)).toBe(200);
    }
  });

  it('host_origin_and_body_cap_rejected: more than 32 KB, declared or streamed', async () => {
    const counted = countingLookups();
    const server = await start({}, { app: counted.app });
    const { token, id } = await newToken(TENANT);
    const request = toolCall(token, 'db_query_readonly', { sql: 'x'.repeat(40_000) });
    for (const chunked of [false, true]) {
      expect((await raw(server.port, { ...request, chunked })).status, `chunked ${chunked}`).toBe(413);
    }
    // A declared length over the cap, with almost no body behind it.
    const lying = withHeaders(mcp(token, 'tools/list'), { 'content-length': '100000' });
    expect((await raw(server.port, { ...lying, body: '{}' })).status).toBe(413);
    // A declared length that is too short: only that much is read, and it is not a request.
    const short = withHeaders(request, { 'content-length': '10' });
    expect((await raw(server.port, short)).status).toBe(400);
    expect(counted.seen.lookups).toBe(1);
    // Nothing over the cap was audited; the truncated body is an authenticated malformed call.
    expect(await rowsOf(id)).toEqual([{ tool_name: 'tools/call', outcome: 'MALFORMED_CALL' }]);
    await server.close();
    expect(summaries()[0]).toMatchObject({ body_too_large: 3 });
  });

  it('serves only POST, GET and DELETE on /mcp', async () => {
    const { port } = await start();
    expect((await raw(port, { path: '/' })).status).toBe(404);
    expect((await raw(port, { path: '/mcp?x=1' })).status).toBe(404);
    expect((await raw(port, { method: 'TRACE' })).status).toBe(405);
  });
});

describe('after authentication', () => {
  it('mcp07_header_body_mismatch_rejected, before any audit row or bucket charge', async () => {
    const { port } = await start();
    const { token } = await newToken(TENANT);
    const request = toolCall(token, 'db_list_schema');
    const before = await counts();
    const code = (answer: Raw) => (JSON.parse(answer.text) as { error: { code: number } }).error.code;
    for (const [header, wrong] of [
      ['MCP-Protocol-Version', '2025-11-25'],
      ['Mcp-Method', 'tools/list'],
      ['Mcp-Name', 'db_query_readonly'],
    ] as const) {
      for (const value of [wrong, undefined]) {
        const headers = { ...request.headers };
        if (value === undefined) delete headers[header];
        else headers[header] = value;
        const answer = await raw(port, { ...request, headers });
        expect([answer.status, code(answer)], `${header}: ${value}`).toEqual([400, -32020]);
      }
    }
    expect(await counts()).toEqual(before);
  });

  it('serves no subscription stream', async () => {
    const { port } = await start();
    const { token } = await newToken(TENANT);
    const answer = await raw(port, mcp(token, 'subscriptions/listen', { notifications: {} }));
    expect([answer.status, answer.text]).toEqual([404, '{"code":"METHOD_NOT_SERVED"}']);
  });

  it('works with StreamableHTTPClientTransport over a socket', async () => {
    const { port } = await start();
    const { token, id } = await newToken(TENANT);
    const client = await connectHttp(port, token);
    expect(client.getNegotiatedProtocolVersion()).toBe(VERSION);
    expect((await client.listTools()).tools).toHaveLength(5);
    expect((await call(client, 'db_query_readonly', { sql: 'SELECT 1 AS one' })).body['rows']).toEqual([{ one: 1 }]);
    expect(await rowsOf(id)).toEqual([{ tool_name: 'db_query_readonly', outcome: 'OK' }]);
    // Discovery and listing are not calls.
    expect(await left(id)).toBe(29);
  });

  it('mcp02_wrong_scope_403 for tools and resources', async () => {
    const { port } = await start();
    const { token, id } = await newToken(TENANT, { scopes: ['read:task'] });
    for (const request of [
      toolCall(token, 'db_list_schema'),
      // Arguments the schema refuses do not get past the scope either.
      toolCall(token, 'db_list_schema', { extra: true }),
      mcp(token, 'resources/read', { uri: 'gatekeeper://audit/recent' }),
    ]) {
      const answer = await raw(port, request);
      expect([answer.status, answer.text]).toEqual([403, '{"code":"FORBIDDEN"}']);
    }
    expect((await rowsOf(id)).map((row) => row.outcome)).toEqual(['FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN']);
    expect(await left(id)).toBe(27);
  });

  it('charges and audits a call the SDK refuses at input validation, exactly once', async () => {
    const { port } = await start();
    const { token, id } = await newToken(TENANT, { scopes: ['read:db', 'write:task'] });
    let expected = 30;
    for (const [name, args] of [
      ['db_list_schema', { extra: true }],
      ['db_query_readonly', { sql: 'SELECT 1', maxRows: 101 }],
      // A refinement of the whole object, not one field.
      ['task_enqueue', taskArgs({ maxSteps: 1, steps: [1, 2].map(() => ({ type: 'RECORD_FINDING', finding: 'x' })) })],
    ] as const) {
      const answer = await raw(port, toolCall(token, name, args));
      expect([answer.status, answer.text.includes('Input validation error')], name).toEqual([200, true]);
      expect(await left(id), name).toBe((expected -= 1));
    }
    // Deeper than the canonical encoding can follow.
    const deep = toolCall(token, 'db_list_schema', { a: 'DEEP' });
    const nested = `${'['.repeat(12_000)}${']'.repeat(12_000)}`;
    await raw(port, { ...deep, body: deep.body!.replace('"DEEP"', nested) });
    expect(await left(id)).toBe(expected - 1);
    expect((await rowsOf(id)).map((row) => row.outcome)).toEqual(Array(4).fill('INVALID_ARGUMENTS'));
  });

  it('audits refused arguments of a caller without a token row, which has no bucket', async () => {
    const who = { tenantId: TENANT, actorId: 'seam', tokenId: null, scopes: new Set(['read:db'] as const) };
    const { port } = await start({ authenticate: async () => who });
    const before = await counts();
    const answer = await raw(port, toolCall(undefined, 'db_list_schema', { extra: true }));
    expect(answer.text).toContain('Input validation error');
    expect(await counts()).toEqual({ ...before, audit: before.audit + 1 });
  });

  const badCalls = (token: string): [string, RawOptions, string][] => [
    ['unknown tool', toolCall(token, 'zz_attacker_tool'), 'tools/call'],
    ['unknown resource', mcp(token, 'resources/read', { uri: 'gatekeeper://zz_attacker' }), 'resources/read'],
    ['string arguments', toolCall(token, 'db_list_schema', 'zz_attacker'), 'tools/call'],
    ['array arguments', toolCall(token, 'db_list_schema', ['zz_attacker']), 'tools/call'],
    ['numeric arguments', toolCall(token, 'db_list_schema', 5), 'tools/call'],
    ['no tool name', mcp(token, 'tools/call', { arguments: {} }), 'tools/call'],
    ['unknown method', mcp(token, 'zz_attacker/method'), 'unknown_method'],
    ['unserved method', mcp(token, 'prompts/list'), 'unknown_method'],
  ];

  it('authenticated malformed calls cost one token each and are audited, without the caller strings', async () => {
    const { port } = await start();
    const { token, id } = await newToken(TENANT);
    let expected = 30;
    for (const [label, request, kind] of badCalls(token)) {
      const answer = await raw(port, request);
      expect(answer.text, label).toContain('error');
      expect(await left(id), label).toBe((expected -= 1));
      expect((await rowsOf(id)).at(-1), label).toEqual({ tool_name: kind, outcome: 'MALFORMED_CALL' });
    }
    expect(await rowsOf(id)).toHaveLength(30 - expected);
    const stored = await admin<{ row: string }>('SELECT a::text AS row FROM audit_events a WHERE token_id = $1', [id]);
    expect(`${stored.rows.map((r) => r.row).join()}${logs.join()}`).not.toContain('zz_attacker');
  });

  /** A POST whose body is sent as written, under the headers of a method. */
  const post = (token: string, body: string, method?: string, headers: OutgoingHttpHeaders = {}): RawOptions => ({
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      ...(method === undefined ? {} : { 'MCP-Protocol-Version': VERSION, 'Mcp-Method': method }),
      ...headers,
    },
    body,
  });
  const message = (fields: Record<string, unknown>) => JSON.stringify({ jsonrpc: '2.0', ...fields });
  const meta = { _meta: envelope };
  const attack = { name: 'db_list_schema', arguments: { zz_attacker: 1 } };

  /** Authenticated requests that no handler takes: label, request, status, audited kind. */
  const untaken = (token: string): [string, RawOptions, number, string][] => {
    const named = { 'Mcp-Name': 'db_list_schema' };
    const bearer = { authorization: `Bearer ${token}` };
    return [
      ['notifications method with an id', post(token, message({ id: 1, method: 'notifications/zz_attacker', params: meta }), 'notifications/zz_attacker'), 404, 'unknown_method'],
      ['unparseable body', post(token, '{', 'tools/call'), 400, 'tools/call'],
      ['empty body', post(token, '', 'tools/call'), 400, 'tools/call'],
      ['batch', post(token, `[${message({ id: 1, method: 'tools/list' })}]`), 400, 'unknown_method'],
      ['batch of notifications', post(token, `[${message({ method: 'notifications/zz_attacker' })}]`), 400, 'unknown_method'],
      ['jsonrpc 1.0', post(token, JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'tools/list', params: meta }), 'tools/list'), 400, 'unknown_method'],
      ['object id', post(token, message({ id: {}, method: 'tools/list', params: meta }), 'tools/list'), 400, 'unknown_method'],
      ['null id on a notification', post(token, message({ id: null, method: 'notifications/zz_attacker', params: meta }), 'notifications/zz_attacker'), 400, 'unknown_method'],
      ['string params', post(token, message({ id: 1, method: 'tools/call', params: 'zz_attacker' }), 'tools/call'), 400, 'tools/call'],
      ['string params without an id', post(token, message({ method: 'notifications/x', params: 'zz_attacker' }), 'notifications/x'), 400, 'unknown_method'],
      ['missing method', post(token, message({ id: 1, params: meta }), 'tools/call'), 400, 'tools/call'],
      ['no _meta', post(token, message({ id: 1, method: 'tools/call', params: attack }), 'tools/call', named), 400, 'tools/call'],
      ['_meta without capabilities', post(token, message({ id: 1, method: 'tools/call', params: { ...attack, _meta: { 'io.modelcontextprotocol/protocolVersion': VERSION } } }), 'tools/call', named), 400, 'tools/call'],
      ['listing without _meta', post(token, message({ id: 1, method: 'tools/list' }), 'tools/list'), 400, 'unknown_method'],
      ['listing with a bad cursor', mcp(token, 'tools/list', { cursor: 5 }), 200, 'unknown_method'],
      ['posted response', post(token, message({ id: 1, result: {} })), 400, 'unknown_method'],
      ['legacy initialize', post(token, message({ id: 1, method: 'initialize', params: {} })), 400, 'unknown_method'],
      ['unsupported protocol version', post(token, message({ id: 1, method: 'tools/list', params: { _meta: { ...envelope, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } } }), 'tools/list', { 'MCP-Protocol-Version': '2030-01-01' }), 400, 'unknown_method'],
      ['text content type', post(token, 'zz_attacker', undefined, { 'content-type': 'text/plain' }), 415, 'unknown_method'],
      ['GET', { method: 'GET', headers: bearer }, 405, 'unknown_method'],
      ['DELETE', { method: 'DELETE', headers: bearer }, 405, 'unknown_method'],
      ['subscriptions/listen', mcp(token, 'subscriptions/listen', { notifications: {} }), 404, 'unknown_method'],
      ['events/stream', mcp(token, 'events/stream'), 404, 'unknown_method'],
    ];
  };

  /** Authenticated requests that are neither charged nor audited. */
  const exempt = (token: string): [string, RawOptions, number][] => [
    // A notification: a method and no id.
    ['notification', post(token, message({ method: 'notifications/cancelled', params: { requestId: 1, ...meta } }), 'notifications/cancelled'), 202],
    // REQ-AUD-001: header/body parity and the body cap come before any audit write.
    ['method header mismatch', post(token, message({ id: 1, method: 'tools/call', params: { ...attack, ...meta } }), 'tools/list'), 400],
    ['missing headers', post(token, message({ id: 1, method: 'tools/call', params: { ...attack, ...meta } })), 400],
    ['notification header mismatch', post(token, message({ method: 'notifications/cancelled', params: meta }), 'tools/list'), 400],
    ['oversized body', post(token, 'x'.repeat(32 * 1024 + 1), 'tools/call'), 413],
  ];

  it('charges and audits once every authenticated request no handler takes', async () => {
    const { port } = await start();
    const { token, id } = await newToken(TENANT);
    let expected = 30;
    for (const [label, request, status, kind] of untaken(token)) {
      // Each case starts from the full bucket less one, so that 30 is never exceeded.
      expect((await raw(port, request)).status, label).toBe(status);
      expect(await left(id), label).toBe((expected -= 1));
      expect((await rowsOf(id)).at(-1)?.tool_name, label).toBe(kind);
      expect(await rowsOf(id), label).toHaveLength(30 - expected);
    }
    for (const [label, request, status] of exempt(token)) {
      expect((await raw(port, request)).status, label).toBe(status);
      expect(await left(id), label).toBe(expected);
      expect(await rowsOf(id), label).toHaveLength(30 - expected);
    }
    const stored = await admin<{ row: string }>('SELECT a::text AS row FROM audit_events a WHERE token_id = $1', [id]);
    expect(`${stored.rows.map((r) => r.row).join()}${logs.join()}`).not.toContain('zz_attacker');
  });

  it('answers each of them 429 once the bucket is empty, and still exempts the rest', async () => {
    const { port } = await start();
    const { token, id } = await newToken(TENANT);
    for (let n = 0; n < 30; n += 1) await raw(port, toolCall(token, 'zz_attacker_tool'));
    for (const [label, request] of untaken(token)) {
      const answer = await raw(port, request);
      expect([answer.status, answer.text], label).toEqual([429, '{"code":"RATE_LIMITED"}']);
    }
    expect((await rowsOf(id)).filter((row) => row.outcome === 'RATE_LIMITED')).toHaveLength(untaken(token).length);
    for (const [label, request, status] of exempt(token)) {
      expect((await raw(port, request)).status, label).toBe(status);
    }
    expect(await rowsOf(id)).toHaveLength(30 + untaken(token).length);
  });

  it('charges no listing or discovery, and a well-formed call exactly once', async () => {
    const { port } = await start();
    const { token, id } = await newToken(TENANT);
    for (const method of ['server/discover', 'tools/list', 'resources/list', 'resources/templates/list']) {
      expect((await raw(port, mcp(token, method))).status, method).toBe(200);
    }
    expect(await left(id)).toBeUndefined();
    await raw(port, toolCall(token, 'db_list_schema'));
    await raw(port, mcp(token, 'resources/read', { uri: 'gatekeeper://manifest' }));
    expect(await left(id)).toBe(28);
    expect((await rowsOf(id)).map((row) => row.outcome)).toEqual(['OK', 'OK']);
  });

  it('answers 429 to a malformed call once the bucket is empty', async () => {
    const { port } = await start();
    const { token, id } = await newToken(TENANT);
    for (let n = 0; n < 30; n += 1) await raw(port, toolCall(token, 'zz_attacker_tool'));
    const answer = await raw(port, toolCall(token, 'zz_attacker_tool'));
    expect([answer.status, answer.text]).toEqual([429, '{"code":"RATE_LIMITED"}']);
    expect((await rowsOf(id)).at(-1)).toEqual({ tool_name: 'tools/call', outcome: 'RATE_LIMITED' });
  });

  it('answers 429 once the token has spent its 30 calls, and audits it', async () => {
    const { port } = await start();
    const one = await newToken(TENANT);
    const other = await newToken(TENANT);
    const answers = await Promise.all(Array.from({ length: 31 }, () => raw(port, toolCall(one.token, 'db_list_schema'))));
    expect(answers.map((answer) => answer.status).sort()).toEqual([...Array(30).fill(200), 429]);
    for (const request of [
      toolCall(one.token, 'db_list_schema'),
      toolCall(one.token, 'db_list_schema', { extra: true }),
      mcp(one.token, 'resources/read', { uri: 'gatekeeper://manifest' }),
    ]) {
      const answer = await raw(port, request);
      expect([answer.status, answer.text]).toEqual([429, '{"code":"RATE_LIMITED"}']);
    }
    expect((await rowsOf(one.id)).filter((row) => row.outcome === 'RATE_LIMITED')).toHaveLength(4);
    expect((await raw(port, toolCall(other.token, 'db_list_schema'))).status).toBe(200);
  });

  it('mcp08_audit_unavailable_fails_closed: 503 and no data', async () => {
    const { port } = await start();
    const { token } = await newToken(TENANT, { scopes: ['read:db', 'write:task'] });
    await failingAudit(async () => {
      for (const request of [
        toolCall(token, 'db_query_readonly', { sql: 'SELECT 1 AS one' }),
        toolCall(token, 'db_query_readonly', { sql: 7 }),
        toolCall(token, 'task_enqueue', taskArgs()),
        mcp(token, 'resources/read', { uri: 'gatekeeper://manifest' }),
      ]) {
        const answer = await raw(port, request);
        expect([answer.status, answer.text]).toEqual([503, '{"code":"AUDIT_UNAVAILABLE"}']);
      }
    });
  });

  it('keeps tenants apart over HTTP', async () => {
    const { port } = await start();
    const scopes = ['read:db', 'write:task', 'read:task', 'read:audit'] as const;
    const mine = await newToken(TENANT, { scopes });
    const theirTenant = await newTenant();
    const theirs = await newToken(theirTenant, { scopes });
    const agentFor = async (token: string) => {
      const client = await connectHttp(port, token);
      return { client, tool: (name: string, args: Record<string, unknown>) => call(client, name, args) };
    };
    const me = await agentFor(mine.token);
    const them = await agentFor(theirs.token);
    const taskId = await newTask(me as unknown as Agent);
    const ticketId = await newTicket();
    expect((await them.tool('task_get_status', { taskId })).body).toEqual({ code: 'NOT_FOUND' });
    expect((await them.tool('task_request_action', statusAction(taskId, ticketId))).body).toEqual({ code: 'NOT_FOUND' });
    const theirTask = await newTask(them as unknown as Agent);
    expect((await them.tool('task_request_action', statusAction(theirTask, ticketId))).body).toEqual({ code: 'NOT_FOUND' });

    const audit = async (client: Client) => {
      const [content] = (await client.readResource({ uri: 'gatekeeper://audit/recent' })).contents;
      return (JSON.parse((content as { text: string }).text) as { rows: { actorId: string; toolName: string }[] }).rows;
    };
    // Their tenant is new, so its rows are exactly its own calls.
    expect((await audit(them.client)).map((row) => row.toolName)).toEqual([
      'task_get_status',
      'task_request_action',
      'task_enqueue',
      'task_request_action',
    ]);
  });
});

describe('server limits and shutdown', () => {
  it('binds 127.0.0.1 and sets the timeouts', async () => {
    const { server } = await start();
    expect(server.address()).toMatchObject({ address: '127.0.0.1' });
    expect([server.headersTimeout, server.requestTimeout, server.keepAliveTimeout]).toEqual([
      HEADERS_TIMEOUT_MS,
      REQUEST_TIMEOUT_MS,
      KEEP_ALIVE_TIMEOUT_MS,
    ]);
  });

  it('closes a connection that never finishes its headers', { timeout: 30_000 }, async () => {
    const { port } = await start();
    const began = Date.now();
    await new Promise<void>((resolve) => {
      const socket = tcpConnect(port, '127.0.0.1', () => socket.write('POST /mcp HTTP/1.1\r\nHost: localhost\r\n'));
      socket.on('data', () => {});
      socket.on('close', () => resolve());
    });
    expect(Date.now() - began).toBeGreaterThan(HEADERS_TIMEOUT_MS - 1000);
    expect(Date.now() - began).toBeLessThan(HEADERS_TIMEOUT_MS + 5000);
  });

  it('lets a request in flight finish, then takes no more', async () => {
    let arrived = (): void => {};
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    const who = { tenantId: TENANT, actorId: 'seam', tokenId: null, scopes: new Set(['read:db'] as const) };
    const server = await start({
      authenticate: async () => {
        arrived();
        await new Promise((resolve) => setTimeout(resolve, 300));
        return who;
      },
    });
    const pending = raw(server.port, toolCall(undefined, 'db_list_schema'));
    await reached;
    const closed = server.close();
    expect((await pending).status).toBe(200);
    await closed;
    await expect(raw(server.port, { method: 'GET' })).rejects.toThrow('ECONNREFUSED');
  });

  it('drops a request that outlasts the grace period', async () => {
    let arrived = (): void => {};
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    const server = await start({ authenticate: () => (arrived(), new Promise(() => {})) });
    const pending = raw(server.port, toolCall(undefined, 'db_list_schema')).then(
      () => 'answered',
      () => 'dropped',
    );
    await reached;
    await server.close(100);
    // The socket was destroyed: the client sees an error or nothing at all.
    expect(await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('dropped'), 500))])).toBe('dropped');
  });
});

/** The program itself, as `tsx src/transports/http.ts`. */
function program(extraEnv: Record<string, string> = {}, args: string[] = []) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/transports/http.ts', ...args], {
    cwd: ROOT,
    env: { PATH: process.env['PATH'], ...env, GATEKEEPER_HTTP_PORT: '0', ...extraEnv },
  });
  children.push(child);
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => (out.stdout += String(chunk)));
  child.stderr.on('data', (chunk) => (out.stderr += String(chunk)));
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  const port = async () => {
    await expect.poll(() => out.stderr, { timeout: 20_000 }).toContain('http listening');
    return Number(/"msg":"http listening","data":\{"host":"127\.0\.0\.1","port":(\d+)\}/.exec(out.stderr)![1]);
  };
  return { child, out, exited, port };
}

describe('the program', () => {
  it('mcp09_no_anonymous_mode_boot', { timeout: 60_000 }, async () => {
    // Nothing that sounds like a switch for it is one.
    const gateway = program(
      { SKIP_AUTH: '1', GATEKEEPER_SKIP_AUTH: 'true', GATEKEEPER_HTTP_ANONYMOUS: '1' },
      ['--skip-auth', '--skipAuth', '--anonymous'],
    );
    const port = await gateway.port();
    for (const request of [
      mcp(undefined, 'server/discover'),
      mcp(undefined, 'tools/list'),
      toolCall(undefined, 'db_list_schema'),
      mcp(undefined, 'resources/read', { uri: 'gatekeeper://manifest' }),
      { method: 'GET' },
    ]) {
      expect((await raw(port, request)).status).toBe(401);
    }
    // Loopback only: another loopback address finds nothing listening.
    await expect(
      new Promise((resolve, reject) => tcpConnect(port, '127.0.0.2').on('connect', resolve).on('error', reject)),
    ).rejects.toThrow('ECONNREFUSED');
    const { token } = await newToken(TENANT);
    expect((await raw(port, toolCall(token, 'db_list_schema'))).status).toBe(200);
    gateway.child.kill('SIGTERM');
    expect(await gateway.exited).toBe(0);
    expect(gateway.out.stdout).toBe('');
    expect(gateway.out.stderr).toContain('"unauthorized":5');
    expect(gateway.out.stderr).toContain('http stopped');
    expect(gateway.out.stderr).not.toContain(token);
  });

  it.each([
    ['no audit key outside development', { NODE_ENV: '', AUDIT_HMAC_KEY: '' }],
    ['a host that is not an address', { GATEKEEPER_HTTP_HOST: 'gateway.local' }],
    ['a public address without allowlists', { GATEKEEPER_HTTP_HOST: '0.0.0.0' }],
  ])('refuses to start with %s', { timeout: 30_000 }, async (_label, extraEnv) => {
    const gateway = program(extraEnv);
    expect(await gateway.exited).toBe(1);
    expect(gateway.out.stdout).toBe('');
    expect(gateway.out.stderr).toContain('http start failed');
  });

  it('Inspector CLI smoke over HTTP', { timeout: 200_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'gk-inspector-http-'));
    try {
      const gateway = program();
      const url = `http://127.0.0.1:${await gateway.port()}/mcp`;
      const { token } = await newToken(TENANT);
      const inspect = (bearer: string, ...method: string[]) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(
            join(ROOT, 'node_modules/.bin/mcp-inspector'),
            ['--cli', '--transport', 'http', '--server-url', url, '--protocol-era', 'modern', '--header', `Authorization: Bearer ${bearer}`, ...method],
            // Its own home, and no proxy variables: the only peer is this machine.
            { cwd: ROOT, timeout: 60_000, env: { PATH: process.env['PATH'], HOME: home } },
          );
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => (stdout += String(chunk)));
          child.stderr.on('data', (chunk) => (stderr += String(chunk)));
          child.stdin.end();
          child.on('close', (status) => resolve({ status, stdout, stderr }));
        });
      const listed = await inspect(token, '--method', 'tools/list');
      expect(listed.status, listed.stderr).toBe(0);
      expect((JSON.parse(listed.stdout) as { tools: unknown[] }).tools).toHaveLength(5);
      const called = await inspect(token, '--method', 'tools/call', '--tool-name', 'db_query_readonly', '--tool-arg', 'sql=SELECT 3 AS three');
      expect(called.status, called.stderr).toBe(0);
      expect(called.stdout).toContain('\\"three\\":3');
      const refused = await inspect(randomBytes(32).toString('base64url'), '--method', 'tools/list');
      expect(refused.status).not.toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
