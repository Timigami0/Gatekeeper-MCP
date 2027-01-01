/** The gateway on a real socket with its own bearer authentication, and an MCP client for it. */
import { request as httpRequest } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadHttpConfig } from '../../src/config/env.js';
import { createLogger } from '../../src/log/logger.js';
import { startHttpServer } from '../../src/transports/http.js';
import { PINNED } from './client.js';
import type { Gateway } from './tasks.js';

/**
 * fetch over node:http from a chosen loopback address. The pre-auth limit is 60 requests a
 * minute for each address, so callers that are different clients use different ones.
 */
export const fetchFrom =
  (localAddress: string) =>
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = Buffer.from(await request.arrayBuffer());
    return new Promise<Response>((resolve, reject) => {
      const outgoing = httpRequest(
        {
          host: url.hostname,
          port: url.port,
          path: url.pathname,
          method: request.method,
          headers: { ...Object.fromEntries(request.headers), 'content-length': body.length },
          localAddress,
          agent: false,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(response.headers)) headers.set(name, String(value));
            const text = Buffer.concat(chunks);
            resolve(new Response(text.length === 0 ? null : text, { status: response.statusCode!, headers }));
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  };

export async function startSocket(gateway: Gateway) {
  const server = await startHttpServer(
    {
      analytics: gateway.pools.analytics,
      app: gateway.pools.app,
      auditKey: gateway.key,
      inboxDir: gateway.inboxDir,
      logger: createLogger(() => {}),
    },
    loadHttpConfig({ GATEKEEPER_HTTP_PORT: '0' }),
  );
  const url = `http://127.0.0.1:${server.port}/mcp`;
  const opened: Client[] = [];
  let addresses = 0;
  /** A loopback address not used before. */
  const address = () => {
    addresses += 1;
    return `127.0.${Math.trunc(addresses / 250) + 1}.${(addresses % 250) + 1}`;
  };
  return {
    url,
    address,
    async connect(token: string): Promise<Client> {
      const client = new Client({ name: 'socket', version: '1' }, PINNED);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          fetch: fetchFrom(address()),
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      opened.push(client);
      return client;
    },
    async stop() {
      await Promise.all(opened.map((client) => client.close()));
      await server.close(500);
    },
  };
}
