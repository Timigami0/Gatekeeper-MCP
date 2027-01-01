import { randomBytes, scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SCRYPT,
  loadApproverConfig,
  loadTokenAdminConfig,
  verifySecret,
} from '../../src/config/approverEnv.js';
import { ConfigError, loadConfig, type Env } from '../../src/config/env.js';

const password = randomBytes(24).toString('base64url');
const salt = randomBytes(16);
const hash = `scrypt:${salt.toString('hex')}:${scryptSync('the secret', salt, 32, SCRYPT).toString('hex')}`;
const url = `postgres://gk_user:${password}@localhost:5432/gatekeeper_app`;
const approver = {
  APPROVER_DATABASE_URL: url,
  APPROVER_OPERATOR_ID: 'op',
  ADMIN_APPROVE_SECRET_HASH: hash,
  AUDIT_HMAC_KEY: randomBytes(32).toString('hex'),
};
const tokenAdmin = {
  TOKEN_ADMIN_DATABASE_URL: url,
  TOKEN_ADMIN_OPERATOR_ID: 'op',
  AUDIT_HMAC_KEY: approver.AUDIT_HMAC_KEY,
};

const recording = (values: Record<string, string>) => {
  const reads = new Set<string>();
  const env = new Proxy(values, { get: (target, name: string) => (reads.add(name), target[name]) });
  return { env: env as Env, reads };
};

describe('operator configuration', () => {
  it('accepts strong values, and reads only its own variables', () => {
    const a = recording({ ...approver });
    expect(loadApproverConfig(a.env).operatorId).toBe('op');
    expect([...a.reads].sort()).toEqual([...Object.keys(approver), 'NODE_ENV'].sort());
    const t = recording({ ...tokenAdmin });
    loadTokenAdminConfig(t.env);
    expect([...t.reads].sort()).toEqual([...Object.keys(tokenAdmin), 'NODE_ENV'].sort());
  });

  it.each([undefined, '', 'production', 'test'])('fails closed with NODE_ENV=%j', (NODE_ENV) => {
    for (const name of Object.keys(approver)) {
      expect(() => loadApproverConfig({ ...approver, NODE_ENV, [name]: '' }), name).toThrow(ConfigError);
    }
    for (const name of Object.keys(tokenAdmin)) {
      expect(() => loadTokenAdminConfig({ ...tokenAdmin, NODE_ENV, [name]: '' }), name).toThrow(ConfigError);
    }
    const weak = 'postgres://u:short@localhost/db';
    expect(() => loadApproverConfig({ ...approver, NODE_ENV, APPROVER_DATABASE_URL: weak })).toThrow(ConfigError);
    expect(() => loadTokenAdminConfig({ ...tokenAdmin, NODE_ENV, AUDIT_HMAC_KEY: 'dev' })).toThrow(ConfigError);
  });

  it('needs a well-formed secret hash in development too, and never echoes it', () => {
    for (const bad of ['plain-secret', 'scrypt:00:00', `${hash}00`, hash.replace('scrypt', 'md5')]) {
      expect(() => loadApproverConfig({ ...approver, NODE_ENV: 'development', ADMIN_APPROVE_SECRET_HASH: bad })).toThrow(
        'ADMIN_APPROVE_SECRET_HASH is not an scrypt hash',
      );
    }
  });

  it('verifies the secret against the hash', () => {
    const { secretHash } = loadApproverConfig(approver);
    expect(verifySecret('the secret', secretHash)).toBe(true);
    expect(verifySecret('the secreT', secretHash)).toBe(false);
  });

  it('takes an inbox only as an absolute path outside the workspace', () => {
    const gateway = { APP_DATABASE_URL: url, ANALYTICS_DATABASE_URL: url, AUDIT_HMAC_KEY: approver.AUDIT_HMAC_KEY };
    expect(loadConfig(gateway).approvalInboxDir).toBeUndefined();
    expect(loadConfig({ ...gateway, APPROVAL_INBOX_DIR: '/var/lib/gatekeeper/inbox' }).approvalInboxDir).toBe(
      '/var/lib/gatekeeper/inbox',
    );
    for (const NODE_ENV of ['development', undefined]) {
      for (const bad of ['inbox', process.cwd(), `${process.cwd()}/inbox`]) {
        expect(() => loadConfig({ ...gateway, NODE_ENV, APPROVAL_INBOX_DIR: bad }), bad).toThrow(ConfigError);
      }
    }
  });
});
