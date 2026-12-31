/** The operator side of the tests: the CLIs as real subprocesses, and their settings. */
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { inject } from 'vitest';
import { SCRYPT, SCRYPT_KEY_BYTES } from '../../src/config/approverEnv.js';
import { connection, ROOT, withClient } from './helpers.js';
import { startTlsProxy } from './tlsProxy.js';

export const SECRET = randomBytes(24).toString('base64url');
const passwords = { approver: randomBytes(24).toString('hex'), tokenAdmin: randomBytes(24).toString('hex') };

export function secretHash(secret: string): string {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString('hex')}:${scryptSync(secret, salt, SCRYPT_KEY_BYTES, SCRYPT).toString('hex')}`;
}

export interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function runCommand(command: string, args: string[], env: Record<string, string>, input = ''): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env: { PATH: process.env['PATH'] ?? '', ...env },
      timeout: 25_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export const runSource = (file: string, args: string[], env: Record<string, string>, input = '') =>
  runCommand(process.execPath, ['--import', 'tsx', `src/cli/${file}.ts`, ...args], env, input);

/** The code a failed command printed, or 'OK'. */
export function codeOf({ status, stderr }: CliResult): string {
  if (status === 0) return 'OK';
  return /"code":"([A-Z_]+)"/.exec(stderr)?.[1] ?? `NO_CODE: ${stderr}`;
}

export async function startOperator(auditKey: string) {
  await withClient(connection('postgres'), async (admin) => {
    await admin.query(`ALTER ROLE gatekeeper_approver PASSWORD '${passwords.approver}'`);
    await admin.query(`ALTER ROLE gatekeeper_token_admin PASSWORD '${passwords.tokenAdmin}'`);
  });
  const proxy = await startTlsProxy();
  const url = (role: string, password: string, port: number) =>
    `postgres://${role}:${password}@127.0.0.1:${port}/gatekeeper_app`;
  const hash = secretHash(SECRET);
  const shared = { AUDIT_HMAC_KEY: auditKey };
  // NODE_ENV=test is the strict configuration: strong values and verified TLS.
  const strict = { NODE_ENV: 'test', NODE_EXTRA_CA_CERTS: proxy.caFile, ...shared };
  return {
    approverEnv: {
      ...strict,
      APPROVER_DATABASE_URL: url('gatekeeper_approver', passwords.approver, proxy.port),
      APPROVER_OPERATOR_ID: 'operator-1',
      ADMIN_APPROVE_SECRET_HASH: hash,
    } as Record<string, string>,
    /** For in-process calls that use the function seams. */
    localApproverEnv: {
      ...shared,
      NODE_ENV: 'development',
      APPROVER_DATABASE_URL: url('gatekeeper_approver', passwords.approver, inject('cluster').port),
      APPROVER_OPERATOR_ID: 'operator-1',
      ADMIN_APPROVE_SECRET_HASH: hash,
    } as Record<string, string>,
    tokenEnv: {
      ...strict,
      TOKEN_ADMIN_DATABASE_URL: url('gatekeeper_token_admin', passwords.tokenAdmin, proxy.port),
      TOKEN_ADMIN_OPERATOR_ID: 'token-operator',
    } as Record<string, string>,
    stop: proxy.stop,
  };
}
