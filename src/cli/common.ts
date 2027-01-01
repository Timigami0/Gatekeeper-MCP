/**
 * What the operator CLIs share. They write to stderr: stdout belongs to the stdio transport,
 * and the ban on it covers all of src/.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { OperatorConfig } from '../config/approverEnv.js';
import { ConfigError } from '../config/env.js';

/** A refusal with a fixed code. The message never holds input or database text. */
export class Refusal extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'Refusal';
  }
}

export type Say = (line: string) => void;

/**
 * Everything outside printable ASCII becomes \uXXXX: control, bidi and zero-width
 * characters, and look-alike letters too. Inside a JSON string this stays valid JSON.
 */
export function printable(text: string): string {
  return text.replace(/[^ -~]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export const sayTo =
  (stream: NodeJS.WritableStream): Say =>
  (line) => {
    stream.write(`${printable(line)}\n`);
  };

export async function withDatabase<T>(config: OperatorConfig, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: 5000,
    // Long enough for a second approval to wait for the first one.
    lock_timeout: 10_000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
    ...(config.isDevelopment ? {} : { ssl: { rejectUnauthorized: true } }),
  });
  // A lost connection is also reported by the next statement.
  client.on('error', () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** True when this module is the program being run, not an import. */
export function isMain(moduleUrl: string): boolean {
  const [, script] = process.argv;
  return script !== undefined && realpathSync(script) === fileURLToPath(moduleUrl);
}

/** Runs a command. A failure prints one code and exits 1: no message, stack or input. */
export async function runCli(command: () => Promise<void>): Promise<void> {
  const say = sayTo(process.stderr);
  try {
    await command();
  } catch (error) {
    process.exitCode = 1;
    if (error instanceof Refusal) {
      say(JSON.stringify({ code: error.code }));
    } else if (error instanceof ConfigError) {
      // Problems name variables, never their values.
      say(JSON.stringify({ code: 'CONFIG_INVALID', problems: error.problems }));
    } else {
      const { code } = error as { code?: unknown };
      say(JSON.stringify({ code: 'INTERNAL_ERROR', cause: typeof code === 'string' ? code : undefined }));
    }
  }
}
