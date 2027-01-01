import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateToken, hashToken } from '../../src/auth/principal.js';
import { loadStdioPrincipal } from '../../src/config/env.js';
import { takeToken } from '../../src/policy/rateLimit.js';
import { TENANT, gatewayEnv, prepareDatabase } from './gateway.js';
import { resetCluster } from './helpers.js';
import { admin, app, newToken } from './security.js';

let pool: pg.Pool;

beforeAll(async () => {
  await prepareDatabase();
  pool = new pg.Pool({ ...app(), max: 31 });
});

afterAll(async () => {
  await pool?.end();
  await resetCluster();
});

describe('api_tokens identity', () => {
  it('resolves tenant, actor, scopes and token id from the hash alone', async () => {
    const { token, id } = await newToken(TENANT, { scopes: ['read:db', 'read:audit'] });
    const principal = await authenticateToken(pool, token);
    expect(principal).toEqual({
      tenantId: TENANT,
      actorId: 'holder',
      tokenId: id,
      scopes: new Set(['read:db', 'read:audit']),
    });
    const stored = await admin<{ row: string; token_hash: Buffer }>(
      'SELECT t::text AS row, token_hash FROM api_tokens t WHERE id = $1',
      [id],
    );
    expect(stored.rows[0]!.token_hash).toEqual(hashToken(token));
    expect(stored.rows[0]!.row).not.toContain(token);
  });

  it('refuses a revoked, an expired, an unknown and a malformed token', async () => {
    const revoked = await newToken(TENANT, { revoked: true });
    const expired = await newToken(TENANT, { expiresIn: '-1 second' });
    for (const token of [revoked.token, expired.token, randomBytes(32).toString('base64url'), '', 'short', `${revoked.token} `]) {
      expect(await authenticateToken(pool, token), token).toBeUndefined();
    }
  });

  it('sends nothing to the database for a malformed token', async () => {
    let queries = 0;
    const counting = { query: async () => ((queries += 1), { rows: [] }) } as unknown as pg.Pool;
    for (const token of ['', 'x'.repeat(42), 'x'.repeat(129), `${'x'.repeat(43)}'`]) {
      expect(await authenticateToken(counting, token)).toBeUndefined();
    }
    expect(queries).toBe(0);
  });

  it('refuses a row whose stored hash is not the one asked for, and an unknown scope', async () => {
    const token = randomBytes(32).toString('base64url');
    const row = { id: 'i', tenant_id: 't', actor_id: 'a', scopes: ['read:db'], token_hash: hashToken(token) };
    const returning = (change: object) => ({ query: async () => ({ rows: [{ ...row, ...change }] }) }) as unknown as pg.Pool;
    expect(await authenticateToken(returning({}), token)).toBeDefined();
    expect(await authenticateToken(returning({ token_hash: hashToken(`${token}x`) }), token)).toBeUndefined();
    expect(await authenticateToken(returning({ token_hash: Buffer.alloc(4) }), token)).toBeUndefined();
    expect(await authenticateToken(returning({ scopes: ['read:db', 'admin'] }), token)).toBeUndefined();
  });

  it('fails when the database does: there is no fallback identity', async () => {
    const down = new pg.Pool({ ...app(), port: 1 });
    await expect(authenticateToken(down, randomBytes(32).toString('base64url'))).rejects.toThrow();
    await down.end();
  });

  it('gives stdio a principal with no token id, from the environment only', () => {
    expect(loadStdioPrincipal(gatewayEnv('read:audit'))).toEqual({
      tenantId: TENANT,
      actorId: 'operator',
      tokenId: null,
      scopes: new Set(['read:audit']),
    });
  });
});

describe('post-auth token bucket', () => {
  const burst = async (tokenId: string, n: number) => {
    // Every call on a connection of its own, open before the burst starts.
    const clients = await Promise.all(Array.from({ length: n }, () => pool.connect()));
    try {
      const taken = await Promise.all(clients.map((client) => takeToken(client, tokenId)));
      return [taken.filter(Boolean).length, taken.filter((ok) => !ok).length];
    } finally {
      for (const client of clients) client.release();
    }
  };
  const age = (tokenId: string, seconds: number) =>
    admin(`UPDATE rate_buckets SET window_started_at = now() - make_interval(secs => $2) WHERE token_id = $1`, [
      tokenId,
      seconds,
    ]);

  it('accepts 30 of 31 concurrent calls and leaves another token alone', async () => {
    const one = await newToken(TENANT);
    const other = await newToken(TENANT);
    expect(await burst(one.id, 31)).toEqual([30, 1]);
    expect(await burst(other.id, 1)).toEqual([1, 0]);
    // The same from a bucket that exists.
    await age(one.id, 61);
    expect(await burst(one.id, 31)).toEqual([30, 1]);
  });

  it('refills once the window is 60 seconds old, not before', async () => {
    const { id } = await newToken(TENANT);
    await burst(id, 30);
    await age(id, 58);
    expect(await takeToken(pool, id)).toBe(false);
    await age(id, 60);
    expect(await takeToken(pool, id)).toBe(true);
  });
});
