import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/log/logger.js';

const CANARY = 'CANARY-9f3ka81Qz';

function capture(message: string, fields?: unknown): string {
  const lines: string[] = [];
  createLogger((line) => lines.push(line)).error(message, fields);
  expect(lines).toHaveLength(1);
  const line = lines[0] ?? '';
  expect(line.endsWith('\n')).toBe(true);
  expect(line.indexOf('\n')).toBe(line.length - 1);
  JSON.parse(line);
  return line;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('logger redaction', () => {
  it.each([
    'token',
    'apiToken',
    'client_secret',
    'password',
    'Authorization',
    'AUDIT_HMAC_KEY',
    'databaseUrl',
    'cookie',
  ])('redacts the %s key at any depth', (key) => {
    const line = capture('m', { a: [{ b: new Map([[key, CANARY]]) }], [key]: { nested: CANARY } });
    expect(line).not.toContain(CANARY);
    expect(line).toContain('[REDACTED]');
  });

  it.each([
    ['bearer token', `got Bearer ${CANARY} from client`],
    ['basic credential', `Authorization: Basic ${CANARY}`],
    ['quoted bearer token', `Bearer "${CANARY}"`],
    ['value starting like a scheme', `password=basic-${CANARY}`],
    ['URL password', `connect postgres://user:${CANARY}@db:5432/app failed`],
    ['URL password with @', `redis://:p@${CANARY}@host`],
    ['query parameter', `GET /x?token=${CANARY}&y=1`],
    ['conninfo', `host=db password=${CANARY} dbname=app`],
    ['quoted JSON', `{"password":"${CANARY} with spaces"}`],
  ])('redacts a %s in the message, a field, and an array', (_label, text) => {
    expect(capture(text)).not.toContain(CANARY);
    expect(capture('m', { note: text, list: [text], [text]: 1 })).not.toContain(CANARY);
  });

  it('redacts Error message, stack, cause, and extra properties', () => {
    const error = new Error(`Bearer ${CANARY}`, {
      cause: new Error(`postgres://u:${CANARY}@h/d`),
    });
    Object.assign(error, { connectionString: CANARY });
    const line = capture('failed', { error });
    expect(line).not.toContain(CANARY);
    expect(line).toContain('"stack"');
    expect(line).toContain('"cause"');
  });

  it('redacts an Error passed directly, URL objects, and Headers', () => {
    expect(capture('m', new Error(`Bearer ${CANARY}`))).not.toContain(CANARY);
    const fields = {
      target: new URL(`https://u:${CANARY}@example.test/`),
      headers: new Headers({ authorization: CANARY }),
    };
    expect(capture('m', fields)).not.toContain(CANARY);
  });

  it('keeps harmless values', () => {
    const line = capture('listening', { port: 3000, ok: true, none: null, who: 'ops' });
    expect(JSON.parse(line)).toMatchObject({
      level: 'error',
      msg: 'listening',
      data: { port: 3000, ok: true, none: null, who: 'ops' },
    });
  });
});

describe('logger robustness', () => {
  it('handles cycles, BigInt, and unreadable or odd values without throwing', () => {
    const cyclic: Record<string, unknown> = { big: 10n ** 30n };
    cyclic['self'] = cyclic;
    const line = capture('m', {
      cyclic,
      hostile: {
        get boom(): never {
          throw new Error('no');
        },
      },
      when: new Date(Number.NaN),
      bytes: Buffer.from(CANARY),
      fn: () => CANARY,
    });
    expect(line).toContain('1000000000000000000000000000000');
    expect(line).toContain('[Circular]');
    expect(line).toContain('[Unreadable]');
    expect(line).not.toContain(CANARY);
  });

  it('keeps a shared, non-cyclic object in both places', () => {
    const shared = { id: 7 };
    expect(JSON.parse(capture('m', { a: shared, b: shared })).data).toEqual({ a: shared, b: shared });
  });

  it('truncates very deep and very wide structures', () => {
    let deep: unknown = CANARY;
    for (let i = 0; i < 100_000; i += 1) deep = [deep];
    expect(capture('m', deep)).toContain('[Truncated]');
    expect(capture('m', Array.from({ length: 5000 }, () => ({})))).toContain('[Truncated]');
  });
});

describe('logger output stream', () => {
  it('writes to stderr only', () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const logger = createLogger();
    logger.info('a');
    logger.warn('b');
    logger.error('c', { token: CANARY });
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(3);
    expect(String(stderr.mock.calls[2]?.[0])).not.toContain(CANARY);
  });
});
