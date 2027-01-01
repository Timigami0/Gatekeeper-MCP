/** Builds one MCP server for one principal. Every transport calls this and nothing else. */
import { randomUUID } from 'node:crypto';
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type pg from 'pg';
import type { z } from 'zod';
import type { Principal } from './auth/principal.js';
import type { AnalyticsDb } from './db/pools.js';
import type { Logger } from './log/logger.js';
import {
  AUDIT_UNAVAILABLE,
  AuditUnavailableError,
  appendAuditInTransaction,
  hashArgs,
  inTransaction,
  recentAudit,
  withPoolClient,
  writeAudit,
  type AuditEvent,
} from './policy/audit.js';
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
import { taskEnqueue } from './tools/taskEnqueue.js';
import { taskGetStatus } from './tools/taskGetStatus.js';
import { taskRequestAction } from './tools/taskRequestAction.js';

export interface ServerDeps {
  readonly analytics: AnalyticsDb;
  readonly app: pg.Pool;
  readonly auditKey: Buffer;
  readonly logger: Logger;
  /** APPROVAL_INBOX_DIR. Without it, approval requests are refused. */
  readonly inboxDir?: string | undefined;
  /** Told the outcome of each call that reached this server, so that HTTP can set a status. */
  readonly onOutcome?: (outcome: string) => void;
  /**
   * Told that a call is being handled, and so charged and audited, by this server. `done`
   * settles once its work and its audit row have been attempted.
   */
  readonly onCall?: (done: Promise<unknown>) => void;
  /** A pause for tests, right after task_request_action has locked the task row. */
  readonly afterTaskLock?: () => Promise<void>;
}

/** Methods that are not calls: when they succeed they are neither charged nor audited. */
export const UNAUDITED_METHODS: ReadonlySet<string> = new Set([
  'server/discover',
  'tools/list',
  'resources/list',
  'resources/templates/list',
]);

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

/** One gatekeeper_app transaction holding a write and the audit row for it. */
export type Transact<T> = (work: (client: pg.ClientBase) => Promise<T>) => Promise<T>;

/** Rejected arguments are unbounded in depth, and too deep a value cannot be encoded. */
function hashable(value: unknown): unknown {
  try {
    canonicalJson(value);
    return value;
  } catch {
    return 'UNENCODABLE_ARGUMENTS';
  }
}

/** The pipeline every call goes through, for one principal. */
function pipeline(deps: ServerDeps, principal: Principal) {
  const { app, auditKey, logger } = deps;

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
   * leaves only if that row was committed. Refused calls are audited too (SD3). A write
   * instead commits its audit row in its own transaction, through `transact`.
   */
  async function audited<T extends Audited>(
    ...call: Parameters<typeof runAudited<T>>
  ): Promise<T> {
    const running = runAudited<T>(...call);
    deps.onCall?.(running);
    const done = await running;
    deps.onOutcome?.(done.outcome);
    return done;
  }

  async function runAudited<T extends Audited>(
    toolName: string,
    args: unknown,
    permitted: boolean,
    work: (transact: Transact<T>) => Promise<T>,
    refuse: (code: string) => T,
  ): Promise<T> {
    const started = process.hrtime.bigint();
    const traceId = randomUUID();
    const eventFor = (done: T): AuditEvent => ({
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
    // The result whose audit row is already committed, if there is one.
    let recorded: T | undefined;
    const transact: Transact<T> = async (write) => {
      const written = await withPoolClient(app, (client) =>
        inTransaction(client, async () => {
          const result = await write(client);
          try {
            await appendAuditInTransaction(client, auditKey, eventFor(result));
          } catch (error) {
            throw new AuditUnavailableError(error);
          }
          return result;
        }),
      );
      recorded = written;
      return written;
    };
    const unavailable = (error: unknown): T => {
      // The SQLSTATE alone: a database message can quote the row.
      const { cause } = error as { cause?: { code?: unknown } };
      logger.error('audit unavailable', { tool: toolName, code: cause?.code });
      return refuse(AUDIT_UNAVAILABLE);
    };

    const stop = await stopCode(permitted);
    let done: T;
    if (stop !== undefined) {
      done = refuse(stop);
    } else {
      try {
        done = await work(transact);
      } catch (error) {
        // The write was rolled back with its audit row.
        if (error instanceof AuditUnavailableError) return unavailable(error);
        logger.error('call failed', { tool: toolName, code: (error as { code?: unknown }).code });
        done = refuse('INTERNAL_ERROR');
      }
    }
    if (done === recorded) return done;
    try {
      await writeAudit(app, auditKey, eventFor(done));
    } catch (error) {
      return unavailable(error);
    }
    return done;
  }

  return audited;
}

/**
 * Charges and audits an authenticated message that no handler took: an unknown tool, resource
 * or method, or anything the SDK or transport refused. The row names one of three fixed kinds;
 * the caller's strings go only into the keyed HMAC. Resolves to the outcome recorded.
 */
export async function recordUnhandled(
  deps: ServerDeps,
  principal: Principal,
  method: string | null,
  name: unknown,
): Promise<string> {
  const kind = method === 'tools/call' || method === 'resources/read' ? method : 'unknown_method';
  const done = await pipeline(deps, principal)<Audited>(
    kind,
    { method, name: typeof name === 'string' ? name : null },
    true,
    async () => ({ outcome: 'MALFORMED_CALL' }),
    (code) => ({ outcome: code }),
  );
  return done.outcome;
}

export function buildServer(deps: ServerDeps, principal: Principal): McpServer {
  const { analytics, app, logger } = deps;
  const server = new McpServer(SERVER_INFO, {
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
    logger: sdkLogger(logger),
  });
  const has = principal.scopes.has.bind(principal.scopes);

  const audited = pipeline(deps, principal);

  const tool = async (
    name: string,
    args: unknown,
    permitted: boolean,
    work: (transact: Transact<ToolOutcome>) => Promise<ToolOutcome>,
  ) => (await audited(name, args, permitted, work, refused)).result;

  /**
   * The SDK refuses arguments that fail the schema before any handler runs. Such a call still
   * goes through `audited`: it costs one call of a token's bucket and leaves a row. A handler
   * never runs for it, so no call is charged twice. stdio has no bucket (SD2), only the row.
   */
  function checked<C extends { inputSchema: z.ZodType }>(name: keyof typeof TOOLS, config: C, permitted: boolean): C {
    const standard = config.inputSchema['~standard'];
    const validate = async (value: unknown) => {
      const result = await standard.validate(value);
      if (result.issues !== undefined) {
        await audited<Audited>(
          name,
          hashable(value),
          permitted,
          async () => ({ outcome: 'INVALID_ARGUMENTS' }),
          (code) => ({ outcome: code }),
        );
      }
      return result;
    };
    // Everything else, the listed JSON schema included, is the schema's own.
    return { ...config, inputSchema: { '~standard': { ...standard, validate } } as unknown as C['inputSchema'] };
  }

  server.registerTool('db_list_schema', checked('db_list_schema', TOOLS.db_list_schema, has('read:db')), async (args) =>
    tool('db_list_schema', args, has('read:db'), () => dbListSchema(analytics, logger)),
  );
  server.registerTool('db_query_readonly', checked('db_query_readonly', TOOLS.db_query_readonly, has('read:db')), async (args) =>
    tool('db_query_readonly', args, has('read:db'), () => dbQueryReadonly(args, analytics, logger)),
  );
  server.registerTool('task_enqueue', checked('task_enqueue', TOOLS.task_enqueue, has('write:task')), async (args) => {
    // SD1 and OP5: analytics steps and export proposals need read:db as well.
    const needsDb = args.steps.some(
      (step) =>
        step.type === 'QUERY_ANALYTICS' ||
        (step.type === 'PROPOSE_ACTION' && step.actionType === 'EXPORT_CSV_DRYRUN'),
    );
    return tool('task_enqueue', args, has('write:task') && (!needsDb || has('read:db')), (transact) =>
      taskEnqueue(args, principal, transact),
    );
  });
  server.registerTool('task_get_status', checked('task_get_status', TOOLS.task_get_status, has('read:task')), async (args) =>
    tool('task_get_status', args, has('read:task'), () => taskGetStatus(args, principal, app)),
  );
  server.registerTool('task_request_action', checked('task_request_action', TOOLS.task_request_action, has('write:task')), async (args) =>
    tool(
      'task_request_action',
      args,
      has('write:task') && (args.actionType !== 'EXPORT_CSV_DRYRUN' || has('read:db')),
      (transact) => taskRequestAction(args, { ...deps, principal, transact }),
    ),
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
