/** Who is calling. It always comes from the server side, never from request arguments. */
import { createHash, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';

export const SCOPES = ['read:db', 'write:task', 'read:task', 'read:audit'] as const;
export type Scope = (typeof SCOPES)[number];

export interface Principal {
  readonly tenantId: string;
  readonly actorId: string;
  /** The api_tokens row behind this identity. Null for stdio only, which has no token. */
  readonly tokenId: string | null;
  readonly scopes: ReadonlySet<Scope>;
}

/** base64url of at least 32 bytes, which is what token creation must issue. */
const BEARER_TOKEN = /^[A-Za-z0-9_-]{43,128}$/;

/** The only form a token is stored in. Plain SHA-256 suffices for a random token of this size. */
export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

interface TokenRow {
  id: string;
  tenant_id: string;
  actor_id: string;
  scopes: string[];
  token_hash: Buffer;
}

const isScope = (value: string): value is Scope => (SCOPES as readonly string[]).includes(value);

/**
 * The principal of a bearer token, or undefined for a malformed, unknown, revoked or expired
 * one. A database error is thrown: there is no identity to fall back to.
 */
export async function authenticateToken(db: Pick<pg.Pool, 'query'>, token: string): Promise<Principal | undefined> {
  if (!BEARER_TOKEN.test(token)) return undefined;
  const hash = hashToken(token);
  const { rows } = await db.query<TokenRow>(
    `SELECT id, tenant_id, actor_id, scopes, token_hash
       FROM public.api_tokens
      WHERE token_hash = $1
        AND revoked_at IS NULL
        AND expires_at > now()`,
    [hash],
  );
  const [row] = rows;
  if (row === undefined || rows.length !== 1) return undefined;
  if (row.token_hash.length !== hash.length || !timingSafeEqual(row.token_hash, hash)) return undefined;
  // A scope this build does not know means the row cannot be interpreted.
  if (!row.scopes.every(isScope)) return undefined;
  return Object.freeze({
    tenantId: row.tenant_id,
    actorId: row.actor_id,
    tokenId: row.id,
    scopes: new Set(row.scopes),
  });
}
