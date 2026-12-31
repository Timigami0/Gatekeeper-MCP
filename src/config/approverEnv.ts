/**
 * Operator configuration, read by the operator CLIs only: the server never imports this file.
 * The approver and the token administrator read separate variables. Fail closed, like env.ts.
 *
 * ADMIN_APPROVE_SECRET_HASH is `scrypt:<salt hex>:<key hex>`, with the parameters below, a
 * salt of 16 to 64 bytes and a 32-byte key.
 */
import { scryptSync, timingSafeEqual } from 'node:crypto';
import { ConfigError, checkDatabaseUrl, checkHmacKey, configReader, fail, type Check, type Env } from './env.js';

export const SCRYPT = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
export const SCRYPT_KEY_BYTES = 32;

export interface SecretHash {
  readonly salt: Buffer;
  readonly key: Buffer;
}

export interface OperatorConfig {
  readonly isDevelopment: boolean;
  readonly databaseUrl: string;
  readonly auditHmacKey: Buffer;
  /** Recorded as approved_by (OQ20) and as the actor of the audit row. */
  readonly operatorId: string;
}

export interface ApproverConfig extends OperatorConfig {
  readonly secretHash: SecretHash;
}

const OPERATOR_ID = /^[A-Za-z0-9._:@-]{1,128}$/;

const checkOperatorId = (raw: string): Check<string> =>
  OPERATOR_ID.test(raw) ? { ok: true, value: raw } : fail('has characters or a length that are not allowed');

function checkSecretHash(raw: string): Check<SecretHash> {
  const match = /^scrypt:((?:[0-9a-f]{2}){16,64}):([0-9a-f]{64})$/.exec(raw);
  if (match === null) return fail('is not an scrypt hash');
  return { ok: true, value: { salt: Buffer.from(match[1]!, 'hex'), key: Buffer.from(match[2]!, 'hex') } };
}

function operatorReader(env: Env, urlName: string, operatorName: string) {
  const reader = configReader(env);
  const databaseUrl = reader.read(urlName, checkDatabaseUrl);
  const auditHmacKey = reader.read('AUDIT_HMAC_KEY', checkHmacKey);
  const operatorId = reader.read(operatorName, checkOperatorId);
  const config =
    databaseUrl === undefined || auditHmacKey === undefined || operatorId === undefined
      ? undefined
      : { isDevelopment: reader.isDevelopment, databaseUrl, auditHmacKey, operatorId };
  return { ...reader, config };
}

export function loadApproverConfig(env: Env): ApproverConfig {
  const { config, read, problems } = operatorReader(env, 'APPROVER_DATABASE_URL', 'APPROVER_OPERATOR_ID');
  const secretHash = read('ADMIN_APPROVE_SECRET_HASH', checkSecretHash);
  if (config === undefined || secretHash === undefined) throw new ConfigError(problems);
  return Object.freeze({ ...config, secretHash });
}

export function loadTokenAdminConfig(env: Env): OperatorConfig {
  const { config, problems } = operatorReader(env, 'TOKEN_ADMIN_DATABASE_URL', 'TOKEN_ADMIN_OPERATOR_ID');
  if (config === undefined) throw new ConfigError(problems);
  return Object.freeze(config);
}

export function verifySecret(secret: string, { salt, key }: SecretHash): boolean {
  return timingSafeEqual(scryptSync(secret, salt, SCRYPT_KEY_BYTES, SCRYPT), key);
}
