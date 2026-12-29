import type { CallToolResult } from '@modelcontextprotocol/server';

export function ok(payload: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

/** A fixed code only: engine messages can hold row values and connection details. */
export function failed(code: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code }) }] };
}
