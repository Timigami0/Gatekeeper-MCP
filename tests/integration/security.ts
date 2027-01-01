/** Tokens, tenants and database access for the identity, rate limit and audit tests. */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { hashToken, type Scope } from '../../src/auth/principal.js';
import { appPassword } from './gateway.js';
import { connection, withClient } from './helpers.js';

export const app = () => connection('gatekeeper_app', 'gatekeeper_app_rw', appPassword);

export const admin = <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, values: unknown[] = []) =>
  withClient(connection('gatekeeper_app'), (client) => client.query<R>(sql, values));

export async function newTenant(): Promise<string> {
  const id = randomUUID();
  await admin('INSERT INTO tenants (id, name) VALUES ($1, $2)', [id, 'another tenant']);
  return id;
}

export interface TokenOptions {
  readonly scopes?: readonly Scope[];
  readonly expiresIn?: string;
  readonly revoked?: boolean;
}

export async function newToken(tenantId: string, { scopes = ['read:db'], expiresIn = '1 hour', revoked = false }: TokenOptions = {}) {
  const token = randomBytes(32).toString('base64url');
  const { rows } = await admin<{ id: string }>(
    `INSERT INTO api_tokens (tenant_id, actor_id, token_hash, scopes, expires_at, revoked_at)
     VALUES ($1, 'holder', $2, $3, now() + $4::interval, CASE WHEN $5 THEN now() END)
     RETURNING id`,
    [tenantId, hashToken(token), scopes, expiresIn, revoked],
  );
  return { token, id: rows[0]!.id };
}
