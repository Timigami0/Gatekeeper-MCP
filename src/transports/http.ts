/**
 * Streamable HTTP: stateless, 2026-07-28 only, a fresh server for every request.
 *
 * Before any audit write, in this order: path, Host and Origin (403), method, 32 KB body cap
 * (413), per-IP shedder (429), bearer token (401), then the SDK's check of the
 * MCP-Protocol-Version, Mcp-Method and Mcp-Name headers against the body (400). The SDK builds
 * a server only after that check, and server.ts then takes the one call from the token's
 * bucket (429), checks scope (403) and writes the audit row (503 if it cannot). Any other
 * authenticated request that no handler takes is charged and audited here, except a
 * notification, a header mismatch and a successful listing.
 *
 * Run as a program it listens on 127.0.0.1 unless configured otherwise. There is no TLS here
 * and no anonymous mode. Nothing is written to stdout.
 */
import { realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, validateHostHeader, validateOriginHeader } from '@modelcontextprotocol/server';
import { authenticateToken, type Principal } from '../auth/principal.js';
import { LOOPBACK_HOSTNAMES, loadConfig, loadHttpConfig, type HttpConfig } from '../config/env.js';
import { createPools } from '../db/pools.js';
import { createDropCounter, type DropCounter } from '../log/dropCounter.js';
import { createLogger, type Logger } from '../log/logger.js';
import { AUDIT_UNAVAILABLE } from '../policy/audit.js';
import { createIpShedder, type IpShedder } from '../policy/rateLimit.js';
import { UNAUDITED_METHODS, buildServer, recordUnhandled, sdkLogger, type ServerDeps } from '../server.js';

export const MCP_PATH = '/mcp';
export const MAX_BODY_BYTES = 32 * 1024;
export const HEADERS_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 15_000;
export const KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const SHUTDOWN_GRACE_MS = 10_000;
export const MAX_CONNECTIONS = 256;

export type Authenticate = (request: Request) => Promise<Principal | undefined>;

const BEARER = /^Bearer ([^\s,]+)$/i;

/** The only way in by default: the hash of the bearer token has to be in api_tokens. */
export function bearerAuthenticator(db: ServerDeps['app']): Authenticate {
  return async (request) => {
    const token = BEARER.exec(request.headers.get('authorization') ?? '')?.[1];
    return token === undefined ? undefined : authenticateToken(db, token);
  };
}

export interface HttpOptions {
  /** A seam for tests. No setting or argument of the program reaches it. */
  readonly authenticate?: Authenticate;
  /** Replaceable so that a test can count the instances. */
  readonly build?: typeof buildServer;
  readonly allowedHosts?: readonly string[];
  readonly allowedOrigins?: readonly string[];
  readonly shedder?: IpShedder;
  readonly drops?: DropCounter;
}

/** The outcomes of a call that HTTP also states in its status. */
const STATUS_OF: ReadonlyMap<string, number> = new Map([
  ['FORBIDDEN', 403],
  ['RATE_LIMITED', 429],
  [AUDIT_UNAVAILABLE, 503],
  ['RATE_LIMIT_UNAVAILABLE', 503],
]);

/** A subscription stays open past revocation, unaudited, and nothing here ever notifies. */
const UNSERVED_METHODS = new Set(['subscriptions/listen', 'events/stream']);

const refusal = (status: number, code: string): Response => Response.json({ code }, { status });

interface Exchange {
  readonly principal: Principal;
  outcome?: string;
  /** Set when a handler took the call, which then charged and audited it. */
  called?: boolean;
}

/** The SDK's code for headers and body that disagree. */
const HEADER_MISMATCH = -32020;

/**
 * Whether an authenticated request that no handler took is nevertheless neither charged nor
 * audited: a real notification (202), a header/body mismatch, which is rejected before any
 * audit write (REQ-AUD-001), and a listing or discovery that succeeded. A body over the cap
 * never gets here: node() answers it 413 before this handler runs.
 */
async function isExempt(method: string, response: Response): Promise<boolean> {
  if (response.status === 202) return true;
  if (response.status !== 200 && response.status !== 400) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => undefined)) as { result?: unknown; error?: { code?: unknown } } | undefined;
  if (response.status === 400) return body?.error?.code === HEADER_MISMATCH;
  return UNAUDITED_METHODS.has(method) && body?.result !== undefined;
}

/** A host name with an optional port, and nothing a URL parser would read another way. */
const HOST_HEADER = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:[0-9]{1,5})?$/i;

export function createHttpHandler(deps: ServerDeps, options: HttpOptions = {}) {
  const {
    authenticate = bearerAuthenticator(deps.app),
    build = buildServer,
    allowedHosts = LOOPBACK_HOSTNAMES,
    allowedOrigins = LOOPBACK_HOSTNAMES,
    shedder = createIpShedder(),
  } = options;
  const drops = options.drops ?? createDropCounter(deps.logger);
  // Reached without a token too, so it is sampled and counted like any other refusal.
  const report = () => drops.add('rejected');
  const mcp = createMcpHandler(
    ({ authInfo }) => {
      const exchange = authInfo?.extra?.['exchange'] as Exchange | undefined;
      // Fail closed: a server is never built without an identity.
      if (exchange === undefined) throw new Error('request without a principal');
      return build(
        {
          ...deps,
          onOutcome: (outcome) => (exchange.outcome = outcome),
          onCall: () => (exchange.called = true),
        },
        exchange.principal,
      );
    },
    { legacy: 'reject', maxRequestBodySize: MAX_BODY_BYTES, logger: sdkLogger(deps.logger), onerror: report },
  );

  const fetch = async (request: Request): Promise<Response> => {
    let principal: Principal | undefined;
    try {
      principal = await authenticate(request);
    } catch (error) {
      // The SQLSTATE alone: a database message can quote the value.
      deps.logger.error('authentication unavailable', { code: (error as { code?: unknown }).code });
      drops.add('auth_unavailable');
      return refusal(401, 'UNAUTHORIZED');
    }
    if (principal === undefined) {
      drops.add('unauthorized');
      return refusal(401, 'UNAUTHORIZED');
    }
    const method = request.headers.get('mcp-method') ?? '';
    const exchange: Exchange = { principal };
    const response = UNSERVED_METHODS.has(method)
      ? refusal(404, 'METHOD_NOT_SERVED')
      : await mcp.fetch(request, {
          authInfo: { token: '', clientId: principal.actorId, scopes: [...principal.scopes], extra: { exchange } },
        });
    // Whatever the SDK did with it, a request no handler took is still one of the token's calls.
    if (exchange.called !== true && !(await isExempt(method, response))) {
      exchange.outcome = await recordUnhandled(deps, principal, method, request.headers.get('mcp-name'));
    }
    const status = STATUS_OF.get(exchange.outcome ?? '');
    return status === undefined ? response : refusal(status, exchange.outcome!);
  };

  /** Writes a refusal that leaves the request body unread, and closes the connection. */
  function turnAway(res: ServerResponse, status: number, code: string): void {
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ code }));
  }

  /** Node keeps only the first of a repeated Host or Authorization. It joins two Origins, which then do not parse. */
  const repeated = (req: IncomingMessage, name: string): boolean => (req.headersDistinct[name]?.length ?? 0) > 1;

  async function node(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { host, origin } = req.headers;
    // DNS rebinding: a browser sends the name it resolved, so only known names are served.
    if (
      host === undefined ||
      repeated(req, 'host') ||
      !HOST_HEADER.test(host) ||
      !validateHostHeader(host, [...allowedHosts]).ok
    ) {
      drops.add('host');
      return turnAway(res, 403, 'FORBIDDEN_HOST');
    }
    if (
      origin !== undefined &&
      (origin === '' || !validateOriginHeader(origin, [...allowedOrigins]).ok)
    ) {
      drops.add('origin');
      return turnAway(res, 403, 'FORBIDDEN_ORIGIN');
    }
    if (req.url !== MCP_PATH) {
      drops.add('path');
      return turnAway(res, 404, 'NOT_FOUND');
    }
    if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
      drops.add('method');
      return turnAway(res, 405, 'METHOD_NOT_ALLOWED');
    }
    if (repeated(req, 'authorization')) {
      drops.add('malformed');
      return turnAway(res, 401, 'UNAUTHORIZED');
    }
    // The socket's address only: forwarding headers are the caller's to write.
    const ip = req.socket.remoteAddress ?? '';
    // toNodeHandler applies the body cap, declared and streamed, before it calls fetch.
    const handle = toNodeHandler(
      {
        fetch: async (request) => {
          if (shedder.allow(ip)) return fetch(request);
          drops.add('shed');
          return refusal(429, 'RATE_LIMITED');
        },
      },
      {
        maxRequestBodySize: MAX_BODY_BYTES,
        onerror: (error) => deps.logger.error('http request failed', { name: error.name }),
      },
    );
    await handle(req, res);
    if (res.statusCode === 413) drops.add('body_too_large');
  }

  return {
    fetch,
    /** For node:http. */
    node: (req: IncomingMessage, res: ServerResponse): Promise<void> =>
      node(req, res).catch((error: unknown) => {
        deps.logger.error('http request failed', { name: (error as Error).name });
        res.destroy();
      }),
    /** A request that node:http could not parse. */
    malformed: () => drops.add('malformed'),
    async close() {
      await mcp.close();
      drops.stop();
    },
  };
}

export interface HttpServer {
  readonly port: number;
  readonly server: Server;
  /** Stops accepting, lets requests in flight finish for the grace period, then drops them. */
  close(graceMs?: number): Promise<void>;
}

export async function startHttpServer(
  deps: ServerDeps,
  config: HttpConfig,
  options: HttpOptions = {},
): Promise<HttpServer> {
  const handler = createHttpHandler(deps, {
    ...options,
    allowedHosts: config.allowedHosts,
    allowedOrigins: config.allowedOrigins,
  });
  // Without a shorter check interval the timeouts are only enforced every 30 s.
  const server = createServer({ connectionsCheckingInterval: 1000 }, (req, res) => void handler.node(req, res));
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.maxConnections = MAX_CONNECTIONS;
  server.on('clientError', (error: NodeJS.ErrnoException, socket) => {
    handler.malformed();
    if (!socket.writable || error.code === 'ECONNRESET') return void socket.destroy();
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  let closing: Promise<void> | undefined;
  return {
    port: (server.address() as AddressInfo).port,
    server,
    close: (graceMs = SHUTDOWN_GRACE_MS) =>
      (closing ??= (async () => {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeIdleConnections();
        const force = setTimeout(() => server.closeAllConnections(), graceMs);
        await closed;
        clearTimeout(force);
        await handler.close();
      })()),
  };
}

async function main(logger: Logger): Promise<void> {
  const config = loadConfig(process.env);
  const http = loadHttpConfig(process.env);
  const pools = createPools(config, logger);
  const running = await startHttpServer(
    { analytics: pools.analytics, app: pools.app, auditKey: config.auditHmacKey, inboxDir: config.approvalInboxDir, logger },
    http,
  );
  logger.info('http listening', { host: http.host, port: running.port });
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    running
      .close()
      .then(() => pools.end())
      .then(() => logger.info('http stopped'))
      .catch((error: unknown) => {
        logger.error('http stop failed', { error });
        process.exitCode = 1;
      });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  const logger = createLogger();
  main(logger).catch((error: unknown) => {
    logger.error('http start failed', { error });
    process.exitCode = 1;
  });
}
