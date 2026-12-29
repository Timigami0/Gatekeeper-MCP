/** Structured JSON lines on stderr only, redacted by key name and by value shape. */

export type Level = 'info' | 'warn' | 'error';

export interface Logger {
  info(message: string, fields?: unknown): void;
  warn(message: string, fields?: unknown): void;
  error(message: string, fields?: unknown): void;
}

const REDACTED = '[REDACTED]';
const SENSITIVE_KEY = /token|secret|passw|pwd|authorization|key|url|uri|dsn|cookie|credential|connectionstring/i;
const MAX_DEPTH = 8;
const MAX_NODES = 2000;

const AUTH_SCHEME = /\b(bearer|basic)(\s+["']?)[^\s"',;]+/gi;
const ASSIGNMENT =
  /((?:password|passwd|pwd|secret|token|api[_-]?key|authorization|hmac[_-]?key)["']?\s{0,8}[=:]\s{0,8})("[^"]*"?|'[^']*'?|(?!(?:bearer|basic)\s)[^\s&;,"']+)/gi;

/** Drops the userinfo of a URL. Works per whitespace-free word, up to its last '@'. */
function scrubUrlCredentials(word: string): string {
  const scheme = word.indexOf('://');
  const at = word.lastIndexOf('@');
  return scheme >= 0 && at > scheme ? `${word.slice(0, scheme + 3)}${REDACTED}${word.slice(at)}` : word;
}

export function scrub(text: string): string {
  return text
    .replace(/\S+/g, scrubUrlCredentials)
    .replace(AUTH_SCHEME, `$1$2${REDACTED}`)
    .replace(ASSIGNMENT, `$1${REDACTED}`);
}

interface Walk {
  readonly ancestors: Set<object>;
  nodes: number;
}

function clean(value: unknown, walk: Walk, depth: number): unknown {
  switch (typeof value) {
    case 'string':
      return scrub(value);
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'object':
      break;
    default:
      return `[${typeof value}]`;
  }
  if (value === null) return null;
  if (walk.ancestors.has(value)) return '[Circular]';
  walk.nodes += 1;
  if (depth >= MAX_DEPTH || walk.nodes > MAX_NODES) return '[Truncated]';

  walk.ancestors.add(value);
  try {
    return cleanObject(value, walk, depth + 1);
  } catch {
    return '[Unreadable]';
  } finally {
    walk.ancestors.delete(value);
  }
}

function cleanEntries(entries: Iterable<[unknown, unknown]>, walk: Walk, depth: number): unknown {
  return Object.fromEntries(
    Array.from(entries, ([rawKey, item]) => {
      const key = String(rawKey);
      return [scrub(key), SENSITIVE_KEY.test(key) ? REDACTED : clean(item, walk, depth)];
    }),
  );
}

function cleanObject(value: object, walk: Walk, depth: number): unknown {
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[Binary]';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (value instanceof URL) return scrub(value.href);
  if (Array.isArray(value) || value instanceof Set) {
    return Array.from(value as Iterable<unknown>, (item) => clean(item, walk, depth));
  }
  if (value instanceof Map || value instanceof Headers || value instanceof URLSearchParams) {
    return cleanEntries(value.entries(), walk, depth);
  }
  if (value instanceof Error) {
    // name, message, stack, and cause are not enumerable, so copy them explicitly.
    const { name, message, stack, cause } = value;
    return cleanEntries(Object.entries({ ...value, name, message, stack, cause }), walk, depth);
  }
  return cleanEntries(Object.entries(value), walk, depth);
}

function format(level: Level, message: string, fields: unknown): string {
  const time = new Date().toISOString();
  try {
    const walk: Walk = { ancestors: new Set(), nodes: 0 };
    const data = fields === undefined ? undefined : clean(fields, walk, 0);
    return JSON.stringify({ time, level, msg: scrub(String(message)), data });
  } catch {
    return JSON.stringify({ time, level, msg: 'log entry could not be serialized' });
  }
}

const toStderr = (line: string): void => {
  process.stderr.write(line);
};

export function createLogger(write: (line: string) => void = toStderr): Logger {
  const at = (level: Level) => (message: string, fields?: unknown) => {
    write(`${format(level, message, fields)}\n`);
  };
  return { info: at('info'), warn: at('warn'), error: at('error') };
}
