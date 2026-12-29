import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { inject } from 'vitest';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const DATABASES = ['gatekeeper_analytics', 'gatekeeper_app'] as const;
export const ROLES = [
  'gatekeeper_ro',
  'gatekeeper_app_rw',
  'gatekeeper_approver',
  'gatekeeper_token_admin',
] as const;
export type Role = (typeof ROLES)[number];

export function connection(database: string, user?: string, password?: string): pg.ClientConfig {
  const cluster = inject('cluster');
  return {
    host: '127.0.0.1',
    port: cluster.port,
    database,
    user: user ?? cluster.adminUser,
    password: password ?? cluster.adminPassword,
  };
}

export async function withClient<T>(config: pg.ClientConfig, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(config);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Runs the real scripts/migrate.sh with only the variables it documents. */
export function migrate(args: string[], overrides: Record<string, string> = {}) {
  const cluster = inject('cluster');
  return spawnSync('bash', [`${ROOT}scripts/migrate.sh`, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env['PATH'],
      PGHOST: '127.0.0.1',
      PGPORT: String(cluster.port),
      PGUSER: cluster.adminUser,
      PGPASSWORD: cluster.adminPassword,
      ...overrides,
    },
  });
}

export function mustMigrate(...args: string[]): void {
  const result = migrate(args);
  if (result.status !== 0) throw new Error(`migrate.sh ${args.join(' ')} failed: ${result.stderr}`);
}

/** Puts the throwaway cluster back to having neither the databases nor the roles. */
export async function resetCluster(): Promise<void> {
  await withClient(connection('postgres'), async (admin) => {
    for (const database of DATABASES) await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    for (const role of ROLES) await admin.query(`DROP ROLE IF EXISTS ${role}`);
  });
}

/** The SQLSTATE a statement or connection fails with, or 'ok'. */
export async function sqlstate(action: Promise<unknown>): Promise<string> {
  try {
    await action;
    return 'ok';
  } catch (error) {
    const { code } = error as { code?: unknown };
    if (typeof code === 'string') return code;
    throw error;
  }
}
