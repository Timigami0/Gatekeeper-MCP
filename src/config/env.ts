/**
 * Gateway configuration. Fail closed: unless NODE_ENV is exactly 'development',
 * every variable must be present and strong. Errors name the variable and never
 * carry its value. Approver and token-admin variables are never read here.
 */
import { isIP } from 'node:net';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCOPES, type Principal, type Scope } from '../auth/principal.js';

export type Env = Readonly<Record<string, string | undefined>>;

export interface Config {
  readonly isDevelopment: boolean;
  readonly appDatabaseUrl: string;
  readonly analyticsDatabaseUrl: string;
  readonly auditHmacKey: Buffer;
  /** Where one-time approval tokens are written. Without it no approval can be requested. */
  readonly approvalInboxDir?: string;
}

export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`invalid configuration: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export type Check<T> = { ok: true; value: T } | { ok: false; reason: string };

export const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

const MIN_PASSWORD_LENGTH = 16;
const MIN_PASSWORD_DISTINCT = 8;
const PLACEHOLDER = /password|passw0rd|change[-_ ]?me|replace|example|placeholder|secret|postgres|qwerty|letmein|123456/i;
// Query parameters can override the URL's host, user, and password in the driver.
const ALLOWED_QUERY_PARAMS = new Set(['sslmode', 'channel_binding']);
const VERIFYING_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);
const MIN_KEY_HEX = 64;
const MAX_KEY_HEX = 256;
const MIN_KEY_DISTINCT = 10;

/** True when the whole string is one shorter unit repeated. */
const isRepeated = (value: string): boolean => /^(.+?)\1+$/s.test(value);

const distinct = (value: string): number => new Set(value).size;

function isWeakPassword(password: string, username: string): boolean {
  return (
    password.length < MIN_PASSWORD_LENGTH ||
    distinct(password) < MIN_PASSWORD_DISTINCT ||
    isRepeated(password) ||
    PLACEHOLDER.test(password) ||
    // Very short user names would match random passwords by chance.
    (username.length >= 4 && password.toLowerCase().includes(username.toLowerCase()))
  );
}

export function checkDatabaseUrl(raw: string, strict: boolean): Check<string> {
  let url: URL;
  let username: string;
  let password: string;
  try {
    url = new URL(raw);
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    return fail('is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return fail('must be a postgres URL');
  }
  if (!strict) return { ok: true, value: raw };

  // The decoded password is checked too, so percent-encoding does not get past this.
  if (/\s/.test(raw) || /\s/.test(password)) return fail('contains whitespace');
  if (url.hostname === '') return fail('must name a host');
  if (!/^\/[^/]+$/.test(url.pathname)) return fail('must name a database');
  if (username === '') return fail('must name a user');
  if (url.hash !== '') return fail('must not have a fragment');
  for (const name of url.searchParams.keys()) {
    if (!ALLOWED_QUERY_PARAMS.has(name)) return fail('has a query parameter that is not allowed');
  }
  const sslModes = url.searchParams.getAll('sslmode');
  if (sslModes.some((mode) => mode.toLowerCase() === 'disable')) return fail('must not disable TLS');
  // The driver also knows modes such as no-verify, which accept any certificate.
  if (sslModes.some((mode) => !VERIFYING_SSL_MODES.has(mode))) {
    return fail('has an sslmode that is not allowed');
  }
  if (isWeakPassword(password, username)) return fail('has a missing or weak password');
  return { ok: true, value: raw };
}

export function checkHmacKey(raw: string, strict: boolean): Check<Buffer> {
  const isHex = raw.length % 2 === 0 && /^[0-9a-f]+$/i.test(raw);
  if (!strict) return { ok: true, value: Buffer.from(raw, isHex ? 'hex' : 'utf8') };

  if (!isHex || raw.length < MIN_KEY_HEX || raw.length > MAX_KEY_HEX) {
    return fail(`must be ${MIN_KEY_HEX} to ${MAX_KEY_HEX} hex characters, an even count`);
  }
  const hex = raw.toLowerCase();
  const counts = new Map<string, number>();
  for (const digit of hex) counts.set(digit, (counts.get(digit) ?? 0) + 1);
  if (
    distinct(hex) < MIN_KEY_DISTINCT ||
    Math.max(...counts.values()) > hex.length / 4 ||
    isRepeated(hex)
  ) {
    return fail('looks like a placeholder or has too little variety');
  }
  return { ok: true, value: Buffer.from(hex, 'hex') };
}

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Whether `path` is the gateway's own directory tree, which an agent works in. */
export function insideWorkspace(path: string): boolean {
  const from = relative(PACKAGE_ROOT, path);
  return from === '' || (from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from));
}

function checkInboxDir(raw: string): Check<string> {
  if (!isAbsolute(raw)) return fail('must be an absolute path');
  if (insideWorkspace(raw)) return fail('must be outside the workspace');
  return { ok: true, value: raw };
}

/** Reads variables one by one, collecting what is wrong with them. */
export function configReader(env: Env) {
  const isDevelopment = env['NODE_ENV'] === 'development';
  const problems: string[] = [];
  const read = <T>(name: string, check: (raw: string, strict: boolean) => Check<T>): T | undefined => {
    const raw = env[name];
    const result = raw === undefined || raw === '' ? fail('is required') : check(raw, !isDevelopment);
    if (result.ok) return result.value;
    problems.push(`${name} ${result.reason}`);
    return undefined;
  };
  return { isDevelopment, problems, read };
}

export function loadConfig(env: Env): Config {
  const { isDevelopment, problems, read } = configReader(env);

  const appDatabaseUrl = read('APP_DATABASE_URL', checkDatabaseUrl);
  const analyticsDatabaseUrl = read('ANALYTICS_DATABASE_URL', checkDatabaseUrl);
  const auditHmacKey = read('AUDIT_HMAC_KEY', checkHmacKey);

  const inbox = env['APPROVAL_INBOX_DIR'];
  const approvalInboxDir = inbox === undefined || inbox === '' ? undefined : read('APPROVAL_INBOX_DIR', checkInboxDir);

  if (
    appDatabaseUrl === undefined ||
    analyticsDatabaseUrl === undefined ||
    auditHmacKey === undefined ||
    problems.length > 0
  ) {
    throw new ConfigError(problems);
  }
  return Object.freeze({
    isDevelopment,
    appDatabaseUrl,
    analyticsDatabaseUrl,
    auditHmacKey,
    ...(approvalInboxDir === undefined ? {} : { approvalInboxDir }),
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTOR_ID = /^[A-Za-z0-9._:@-]{1,128}$/;

/**
 * The stdio identity: a trusted local operator boundary (ADR-003). There are no defaults
 * and no relaxed mode, so all three variables are required even in development.
 */
export function loadStdioPrincipal(env: Env): Principal {
  const problems: string[] = [];
  const read = <T>(name: string, parse: (raw: string) => T | undefined, rule: string): T | undefined => {
    const raw = env[name];
    const value = raw === undefined || raw === '' ? undefined : parse(raw);
    if (value === undefined) problems.push(`${name} ${raw === undefined || raw === '' ? 'is required' : rule}`);
    return value;
  };
  const matching = (pattern: RegExp) => (raw: string) => (pattern.test(raw) ? raw : undefined);

  const tenantId = read('GATEKEEPER_STDIO_TENANT_ID', matching(UUID), 'must be a UUID');
  const actorId = read('GATEKEEPER_STDIO_ACTOR_ID', matching(ACTOR_ID), 'has characters or a length that are not allowed');
  const scopes = read(
    'GATEKEEPER_STDIO_SCOPES',
    (raw) => {
      const items = raw.split(',');
      return items.every((item): item is Scope => (SCOPES as readonly string[]).includes(item))
        ? new Set<Scope>(items)
        : undefined;
    },
    `must be a comma-separated list of: ${SCOPES.join(', ')}`,
  );

  if (tenantId === undefined || actorId === undefined || scopes === undefined) {
    throw new ConfigError(problems);
  }
  return Object.freeze({ tenantId, actorId, tokenId: null, scopes });
}

export interface HttpConfig {
  readonly host: string;
  readonly port: number;
  /** Host and Origin hostnames that are served, without ports. IPv6 in brackets. */
  readonly allowedHosts: readonly string[];
  readonly allowedOrigins: readonly string[];
}

export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 3000;
export const LOOPBACK_HOSTNAMES: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

const HOSTNAME = /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)$/i;

const isLoopback = (host: string): boolean => host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));

/**
 * Where the HTTP transport listens and which names it answers to. A set value is checked the
 * same way in every mode. Unset, it listens on loopback only and serves loopback names only;
 * any other address needs both allowlists to be written out.
 */
export function loadHttpConfig(env: Env): HttpConfig {
  const problems: string[] = [];
  const given = (name: string): string | undefined => (env[name] === '' ? undefined : env[name]);

  const host = given('GATEKEEPER_HTTP_HOST') ?? DEFAULT_HTTP_HOST;
  if (isIP(host) === 0) problems.push('GATEKEEPER_HTTP_HOST must be an IP address');

  const rawPort = given('GATEKEEPER_HTTP_PORT') ?? String(DEFAULT_HTTP_PORT);
  const port = /^[0-9]{1,5}$/.test(rawPort) ? Number(rawPort) : -1;
  if (port < 0 || port > 65_535) problems.push('GATEKEEPER_HTTP_PORT must be an integer from 0 to 65535');

  const names = (name: string): readonly string[] => {
    const raw = given(name);
    if (raw === undefined) {
      if (!isLoopback(host)) problems.push(`${name} is required when the address is not loopback`);
      return LOOPBACK_HOSTNAMES;
    }
    const items = raw.split(',');
    if (!items.every((item) => HOSTNAME.test(item))) {
      problems.push(`${name} must be a comma-separated list of hostnames without ports`);
    }
    return items.map((item) => item.toLowerCase());
  };
  const allowedHosts = names('GATEKEEPER_HTTP_ALLOWED_HOSTS');
  const allowedOrigins = names('GATEKEEPER_HTTP_ALLOWED_ORIGINS');

  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze({ host, port, allowedHosts, allowedOrigins });
}
