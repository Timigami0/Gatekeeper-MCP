/** Builds one MCP server for one principal. Every transport calls this and nothing else. */
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { Principal } from './auth/principal.js';
import type { AnalyticsDb } from './db/pools.js';
import type { Logger } from './log/logger.js';
import {
  RESOURCES,
  SERVER_INFO,
  TOOLS,
  buildManifest,
  canonicalJson,
  manifestDigest,
} from './policy/manifest.js';
import { dbListSchema } from './tools/dbListSchema.js';
import { dbQueryReadonly } from './tools/dbQueryReadonly.js';
import { failed } from './tools/result.js';

export interface ServerDeps {
  readonly analytics: AnalyticsDb;
  readonly logger: Logger;
}

/** Without this the SDK logs through the global logger, whose debug level writes to stdout. */
export function sdkLogger(logger: Logger) {
  return {
    debug: () => {},
    warn: (message: unknown) => logger.warn('mcp sdk warning', { message: String(message) }),
  };
}

export function buildServer({ analytics, logger }: ServerDeps, principal: Principal): McpServer {
  const server = new McpServer(SERVER_INFO, {
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
    logger: sdkLogger(logger),
  });
  const mayReadDb = principal.scopes.has('read:db');

  server.registerTool('db_list_schema', TOOLS.db_list_schema, async () =>
    mayReadDb ? dbListSchema(analytics, logger) : failed('FORBIDDEN'),
  );
  server.registerTool('db_query_readonly', TOOLS.db_query_readonly, async (args) =>
    mayReadDb ? dbQueryReadonly(args, analytics, logger) : failed('FORBIDDEN'),
  );

  const { uri, ...metadata } = RESOURCES.manifest;
  server.registerResource(
    'manifest',
    uri,
    { ...metadata, cacheHint: { ttlMs: 0, cacheScope: 'private' } },
    async () => {
      if (!mayReadDb && !principal.scopes.has('read:task')) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, 'FORBIDDEN');
      }
      const manifest = buildManifest();
      const body = canonicalJson({ manifest, sha256: manifestDigest(manifest) });
      return { contents: [{ uri, mimeType: metadata.mimeType, text: body }] };
    },
  );
  return server;
}
