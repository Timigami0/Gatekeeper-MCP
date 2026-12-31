/** A real MCP client over Streamable HTTP, wired to the handler without a socket. */
import { Client, SdkHttpError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Principal, Scope } from '../../src/auth/principal.js';
import type { createHttpHandler } from '../../src/transports/http.js';
import { TENANT } from './gateway.js';

export const principal = (...scopes: Scope[]): Principal => ({
  tenantId: TENANT,
  actorId: 'tester',
  tokenId: null,
  scopes: new Set(scopes),
});

export const PINNED = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as const;

export async function connect(handler: ReturnType<typeof createHttpHandler>): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' }, PINNED);
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://gateway.invalid/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }),
  );
  return client;
}

export interface Outcome {
  readonly isError: boolean;
  readonly text: string;
  /** The JSON body, or an empty object for a plain-text message. */
  readonly body: Record<string, unknown>;
  /** Set when the gateway refused with an HTTP status, which the client SDK throws. */
  readonly status?: number;
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Outcome> {
  let result;
  try {
    result = await client.callTool({ name, arguments: args });
  } catch (error) {
    if (!(error instanceof SdkHttpError)) throw error;
    const { status, text = '' } = error.data as { status: number; text?: string };
    return { isError: true, text, body: JSON.parse(text) as Record<string, unknown>, status };
  }
  const [first] = result.content as { type: string; text: string }[];
  const text = first!.text;
  return {
    isError: result.isError === true,
    text,
    body: text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}
