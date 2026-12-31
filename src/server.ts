/** Builds one MCP server for one principal. Every transport calls this and nothing else. */
import { randomUUID } from 'node:crypto';
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type pg from 'pg';
import type { Principal } from './auth/principal.js';
import type { AnalyticsDb } from './db/pools.js';
import type { Logger } from './log/logger.js';
import { AUDIT_UNAVAILABLE, hashArgs, recentAudit, writeAudit } from './policy/audit.js';
import {
  RESOURCES,
  SERVER_INFO,
  TOOLS,
  buildManifest,
  canonicalJson,
  manifestDigest,
} from './policy/manifest.js';
import { takeToken } from './policy/rateLimit.js';
import { dbListSchema } from './tools/dbListSchema.js';
import { dbQueryReadonly } from './tools/dbQueryReadonly.js';
import { refused, type ToolOutcome } from './tools/result.js';

export interface ServerDeps {
  readonly analytics: AnalyticsDb;
  readonly app: pg.Pool;
  readonly auditKey: Buffer;
  readonly logger: Logger;
}

/** Without this the SDK logs through the global logger, whose debug level writes to stdout. */
export function sdkLogger(logger: Logger) {
  return {
    debug: () => {},
    warn: (message: unknown) => logger.warn('mcp sdk warning', { message: String(message) }),
  };
}

interface Audited {
  readonly outcome: string;
  readonly riskFlags?: readonly string[];
}

export function buildServer({ analytics, app, auditKey, logger }: ServerDeps, principal: Principal): McpServer {
  const server = new McpServer(SERVER_INFO, {
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
    logger: sdkLogger(logger),
  });
  const has = principal.scopes.has.bind(principal.scopes);

  /** The code that stops a call before any work is done, if there is one. */
  async function stopCode(permitted: boolean): Promise<string | undefined> {
    const { tokenId } = principal;
    if (tokenId !== null) {
      try {
        if (!(await takeToken(app, tokenId))) return 'RATE_LIMITED';
      } catch (error) {
        logger.error('rate limit unavailable', { code: (error as { code?: unknown }).code });
        return 'RATE_LIMIT_UNAVAILABLE';
      }
    }
    return permitted ? undefined : 'FORBIDDEN';
  }

  /**
   * Every call goes through here: rate limit, scope, work, then its audit row. The result
   * leaves only if that row was committed. Refused calls are audited too (SD3).
   */
  async function audited<T extends Audited>(
    toolName: string,
    args: unknown,
    permitted: boolean,
    work: () => Promise<T>,
    refuse: (code: string) => T,
  ): Promise<T> {
    const started = process.hrtime.bigint();
    const traceId = randomUUID();
    const stop = await stopCode(permitted);
    let done: T;
    if (stop !== undefined) {
      done = refuse(stop);
    } else {
      try {
        done = await work();
      } catch (error) {
        logger.error('call failed', { tool: toolName, code: (error as { code?: unknown }).code });
        done = refuse('INTERNAL_ERROR');
      }
    }
    try {
      await writeAudit(app, auditKey, {
        traceId,
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        tokenId: principal.tokenId,
        toolName,
        argsHmac: hashArgs(auditKey, args),
        durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
        outcome: done.outcome,
        riskFlags: done.riskFlags ?? [],
      });
    } catch (error) {
      // The SQLSTATE alone: a database message can quote the row.
      const { cause } = error as { cause?: { code?: unknown } };
      logger.error('audit unavailable', { tool: toolName, code: cause?.code });
      return refuse(AUDIT_UNAVAILABLE);
    }
    return done;
  }

  const tool = async (name: string, args: unknown, permitted: boolean, work: () => Promise<ToolOutcome>) =>
    (await audited(name, args, permitted, work, refused)).result;

  server.registerTool('db_list_schema', TOOLS.db_list_schema, async (args) =>
    tool('db_list_schema', args, has('read:db'), () => dbListSchema(analytics, logger)),
  );
  server.registerTool('db_query_readonly', TOOLS.db_query_readonly, async (args) =>
    tool('db_query_readonly', args, has('read:db'), () => dbQueryReadonly(args, analytics, logger)),
  );

  /** A JSON resource that is never cached. A refusal is a protocol error carrying the code. */
  function resource(
    name: keyof typeof RESOURCES,
    permitted: boolean,
    read: () => Promise<string> | string,
  ): void {
    const { uri, ...metadata } = RESOURCES[name];
    server.registerResource(name, uri, { ...metadata, cacheHint: { ttlMs: 0, cacheScope: 'private' } }, async () => {
      const done = await audited<Audited & { text?: string; failure?: string }>(
        uri,
        { uri },
        permitted,
        async () => ({ outcome: 'OK', text: await read() }),
        (code) => ({ outcome: code, failure: code }),
      );
      if (done.text === undefined) {
        const kind = done.failure === 'FORBIDDEN' ? ProtocolErrorCode.InvalidRequest : ProtocolErrorCode.InternalError;
        throw new ProtocolError(kind, done.failure ?? 'INTERNAL_ERROR');
      }
      return { contents: [{ uri, mimeType: metadata.mimeType, text: done.text }] };
    });
  }

  resource('manifest', has('read:db') || has('read:task'), () => {
    const manifest = buildManifest();
    return canonicalJson({ manifest, sha256: manifestDigest(manifest) });
  });
  resource('audit_recent', has('read:audit'), async () =>
    JSON.stringify({ rows: await recentAudit(app, principal.tenantId) }),
  );
  return server;
}
