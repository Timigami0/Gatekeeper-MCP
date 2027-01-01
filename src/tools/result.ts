import type { CallToolResult } from '@modelcontextprotocol/server';

export function ok(payload: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

/** A fixed code only: engine messages can hold row values and connection details. */
export function failed(code: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code }) }] };
}

/** A result with what the audit row records about it. */
export interface ToolOutcome {
  readonly result: CallToolResult;
  readonly outcome: string;
  readonly riskFlags: readonly string[];
}

export const succeeded = (payload: unknown, riskFlags: readonly string[] = []): ToolOutcome => ({
  result: ok(payload),
  outcome: 'OK',
  riskFlags,
});

export const refused = (code: string): ToolOutcome => ({ result: failed(code), outcome: code, riskFlags: [] });
