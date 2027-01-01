/** A migrated and seeded throwaway database, and the settings a gateway needs to use it. */
import { randomBytes } from 'node:crypto';
import { inject } from 'vitest';
import { connection, mustMigrate, resetCluster, withClient } from './helpers.js';

export const TENANT = '00000000-0000-4000-8000-000000000001';

const password = randomBytes(24).toString('hex');
export const appPassword = randomBytes(24).toString('hex');

export async function prepareDatabase(): Promise<void> {
  await resetCluster();
  mustMigrate('bootstrap');
  mustMigrate('up');
  mustMigrate('seed');
  await withClient(connection('postgres'), async (admin) => {
    await admin.query(`ALTER ROLE gatekeeper_ro PASSWORD '${password}'`);
    await admin.query(`ALTER ROLE gatekeeper_app_rw PASSWORD '${appPassword}'`);
  });
  // Calls are audited, so the tenant has to exist. Its audit head comes with it.
  await withClient(connection('gatekeeper_app'), (admin) =>
    admin.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [TENANT, 'test tenant']),
  );
}

export function gatewayEnv(scopes = 'read:db'): Record<string, string> {
  const at = `127.0.0.1:${inject('cluster').port}`;
  return {
    NODE_ENV: 'development',
    ANALYTICS_DATABASE_URL: `postgres://gatekeeper_ro:${password}@${at}/gatekeeper_analytics`,
    APP_DATABASE_URL: `postgres://gatekeeper_app_rw:${appPassword}@${at}/gatekeeper_app`,
    AUDIT_HMAC_KEY: randomBytes(32).toString('hex'),
    GATEKEEPER_STDIO_TENANT_ID: TENANT,
    GATEKEEPER_STDIO_ACTOR_ID: 'operator',
    GATEKEEPER_STDIO_SCOPES: scopes,
  };
}
