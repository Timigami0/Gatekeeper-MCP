import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, type Env } from '../../src/config/env.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PASSWORD = randomBytes(24).toString('base64url');
const KEY = randomBytes(32).toString('hex');
const url = (password: string, database = 'gatekeeper_app') =>
  `postgres://gk_user:${password}@localhost:5432/${database}`;

const strong = {
  APP_DATABASE_URL: url(PASSWORD),
  ANALYTICS_DATABASE_URL: url(PASSWORD, 'gatekeeper_analytics'),
  AUDIT_HMAC_KEY: KEY,
};

const REQUIRED = Object.keys(strong) as (keyof typeof strong)[];
const DB_URLS = ['APP_DATABASE_URL', 'ANALYTICS_DATABASE_URL'] as const;

const weakUrls: Record<string, string> = {
  'no password': 'postgres://gk_user@localhost/db',
  'short password': url('Ab3$xY9!'),
  'default password': url('postgres'),
  placeholder: url('changeme-changeme-42'),
  'low variety': url('a'.repeat(32)),
  'repeated unit': url('Abcd1234Abcd1234'),
  'contains user': url(`gk_user-${PASSWORD}`),
  'not a URL': 'not a url',
  'bad escape': url('%E0%A4%A'),
  'wrong scheme': `mysql://gk_user:${PASSWORD}@localhost/db`,
  'no host': 'postgres:///db',
  'no database': `postgres://gk_user:${PASSWORD}@localhost`,
  'no user': `postgres://:${PASSWORD}@localhost/db`,
  'password override': `${url(PASSWORD)}?password=weak`,
  'host override': `${url(PASSWORD)}?host=elsewhere`,
  'surrounding space': ` ${url(PASSWORD)}`,
  'inner space': url(`${PASSWORD} ${PASSWORD.slice(0, 8)}`),
  'inner tab': url(`${PASSWORD}\t${PASSWORD.slice(0, 8)}`),
  'encoded space': url(`${PASSWORD}%20tail`),
  'encoded newline': url(`${PASSWORD}%0A`),
  'space outside password': `${url(PASSWORD)}?sslmode=require me`,
  // Long enough, not a repeated unit, no placeholder: only the distinct minimum refuses it.
  'too few distinct characters': url('aaaabbbbccccaaab'),
  'TLS disabled': `${url(PASSWORD)}?sslmode=disable`,
  'TLS disabled, mixed case': `${url(PASSWORD)}?sslmode=require&sslmode=DISABLE`,
  'TLS without certificate check': `${url(PASSWORD)}?sslmode=no-verify`,
  'TLS optional': `${url(PASSWORD)}?sslmode=prefer`,
};

const weakKeys: Record<string, string> = {
  'too short': KEY.slice(0, 62),
  'odd length': `${KEY}a`,
  'not hex': 'z'.repeat(64),
  'all zero': '0'.repeat(64),
  'repeated unit': '0123456789abcdef'.repeat(4),
  'low variety': 'deadbeefcafebabe0000000000000000deadbeefcafebabe1111111111111111',
  'one digit dominates': `${'0'.repeat(48)}123456789abcdef1`,
  'trailing newline': `${KEY}\n`,
};

const problemsFor = (env: Env): readonly string[] => {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  return [];
};

const NON_DEVELOPMENT = [undefined, '', 'production', 'test', 'Development', 'development '];

describe.each(NON_DEVELOPMENT)('loadConfig fails closed with NODE_ENV=%j', (nodeEnv) => {
  const base: Env = { ...strong, NODE_ENV: nodeEnv };

  it('accepts strong values', () => {
    const config = loadConfig(base);
    expect(config.isDevelopment).toBe(false);
    expect(config.auditHmacKey).toEqual(Buffer.from(KEY, 'hex'));
  });

  it.each(REQUIRED)('refuses a missing or empty %s', (name) => {
    for (const value of [undefined, '']) {
      expect(problemsFor({ ...base, [name]: value })).toEqual([`${name} is required`]);
    }
  });

  it.each(DB_URLS)('refuses every weak %s without echoing it', (name) => {
    for (const [label, value] of Object.entries(weakUrls)) {
      const problems = problemsFor({ ...base, [name]: value });
      expect(problems, label).toHaveLength(1);
      expect(problems[0], label).toMatch(new RegExp(`^${name} `));
      expect(problems[0], label).not.toContain(value);
      expect(problems[0], label).not.toContain(PASSWORD);
    }
  });

  it('refuses every weak AUDIT_HMAC_KEY without echoing it', () => {
    for (const [label, value] of Object.entries(weakKeys)) {
      const problems = problemsFor({ ...base, AUDIT_HMAC_KEY: value });
      expect(problems, label).toHaveLength(1);
      expect(problems[0], label).toMatch(/^AUDIT_HMAC_KEY /);
      expect(problems[0], label).not.toContain(value);
    }
  });
});

it.each(['require', 'verify-ca', 'verify-full'])('accepts sslmode=%s outside development', (mode) => {
  expect(problemsFor({ ...strong, APP_DATABASE_URL: `${url(PASSWORD)}?sslmode=${mode}` })).toEqual([]);
});

describe('loadConfig in development', () => {
  const weak: Env = {
    NODE_ENV: 'development',
    APP_DATABASE_URL: 'postgres://localhost/app',
    ANALYTICS_DATABASE_URL: 'postgres://u:p@localhost/analytics',
    AUDIT_HMAC_KEY: 'dev',
  };

  it('accepts weak values', () => {
    expect(loadConfig(weak).isDevelopment).toBe(true);
  });

  it.each(REQUIRED)('still requires %s', (name) => {
    expect(problemsFor({ ...weak, [name]: undefined })).toEqual([`${name} is required`]);
  });
});

it('never reads approver or token-admin variables', () => {
  const reads = new Set<string>();
  const env = new Proxy<Record<string, string>>(
    { ...strong },
    {
      get: (target, name: string) => {
        reads.add(name);
        return target[name];
      },
    },
  );
  loadConfig(env);
  expect([...reads].sort()).toEqual([...REQUIRED, 'APPROVAL_INBOX_DIR', 'NODE_ENV'].sort());
});

describe('boot', () => {
  const boot = (env: Record<string, string>) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/boot.ts'], {
      cwd: ROOT,
      env: { PATH: process.env['PATH'] ?? '', ...env },
      encoding: 'utf8',
    });

  it('exits non-zero with a redacted stderr line and empty stdout', () => {
    const result = boot({ ...strong, APP_DATABASE_URL: url('changeme') });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('APP_DATABASE_URL has a missing or weak password');
    expect(result.stderr).not.toContain('changeme');
    expect(result.stderr).not.toContain(KEY);
  });

  it('exits zero with strong values and empty stdout', () => {
    const result = boot(strong);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });
});

it('keeps .env.example free of values', () => {
  const lines = readFileSync(`${ROOT}/.env.example`, 'utf8').split('\n');
  const assignments = lines.filter((line) => line !== '' && !line.startsWith('#'));
  expect(assignments).toEqual(['NODE_ENV=', ...REQUIRED.map((name) => `${name}=`), 'GATEKEEPER_STDIO_TENANT_ID=', 'GATEKEEPER_STDIO_ACTOR_ID=', 'GATEKEEPER_STDIO_SCOPES=']);
});
