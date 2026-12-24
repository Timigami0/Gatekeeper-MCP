/**
 * Streamable HTTP as a request handler: stateless, 2026-07-28 only, a fresh server for
 * every request. Nothing here listens on a socket.
 *
 * There is no authentication until Card 2.1, so the default authenticator knows nobody
 * and every request gets 401. Host and Origin checks and rate limits are Card 2.1 too.
 */
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Principal } from '../auth/principal.js';
import { buildServer, sdkLogger, type ServerDeps } from '../server.js';

export const MAX_BODY_BYTES = 32 * 1024;

export type Authenticate = (request: Request) => Promise<Principal | undefined>;

export const denyAll: Authenticate = async () => undefined;

export interface HttpOptions {
  readonly authenticate?: Authenticate;
  /** Replaceable so that a test can count the instances. */
  readonly build?: typeof buildServer;
}

const refusal = (status: number, code: string): Response => Response.json({ code }, { status });

export function createHttpHandler(deps: ServerDeps, options: HttpOptions = {}) {
  const { authenticate = denyAll, build = buildServer } = options;
  const report = (error: Error) => deps.logger.warn('mcp request refused or failed', { name: error.name });
  const mcp = createMcpHandler(
    ({ authInfo }) => {
      const principal = authInfo?.extra?.['principal'] as Principal | undefined;
      // Fail closed: a server is never built without an identity.
      if (principal === undefined) throw new Error('request without a principal');
      return build(deps, principal);
    },
    { legacy: 'reject', maxRequestBodySize: MAX_BODY_BYTES, logger: sdkLogger(deps.logger), onerror: report },
  );

  const fetch = async (request: Request): Promise<Response> => {
    let principal: Principal | undefined;
    try {
      principal = await authenticate(request);
    } catch (error) {
      report(error as Error);
    }
    if (principal === undefined) return refusal(401, 'UNAUTHORIZED');
    return mcp.fetch(request, {
      authInfo: { token: '', clientId: principal.actorId, scopes: [...principal.scopes], extra: { principal } },
    });
  };

  return {
    fetch,
    /** For node:http. The body cap applies while the body is read. */
    node: toNodeHandler({ fetch }, { maxRequestBodySize: MAX_BODY_BYTES, onerror: report }),
    close: () => mcp.close(),
  };
}
