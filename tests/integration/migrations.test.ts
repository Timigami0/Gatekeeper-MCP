import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connection, DATABASES, migrate, mustMigrate, resetCluster, ROLES, withClient } from './helpers.js';

// Everything a migration or roles.sql can leave behind, including privilege changes.
const SNAPSHOT = `
  WITH ns AS (
    SELECT oid, nspname, nspacl, nspowner FROM pg_namespace
     WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
  )
  SELECT item FROM (
    SELECT format('schema %s', nspname) AS item FROM ns
    UNION ALL
    SELECT format('schema-acl %s %s %s', nspname, a.grantee::regrole, a.privilege_type)
      FROM ns, aclexplode(coalesce(nspacl, acldefault('n', nspowner))) a
    UNION ALL
    SELECT format('relation %s.%s %s', nspname, relname, relkind)
      FROM pg_class c JOIN ns ON ns.oid = c.relnamespace
    UNION ALL
    SELECT format('type %s.%s', nspname, typname) FROM pg_type t JOIN ns ON ns.oid = t.typnamespace
    UNION ALL
    SELECT format('function %s.%s', nspname, proname) FROM pg_proc p JOIN ns ON ns.oid = p.pronamespace
    UNION ALL
    SELECT format('trigger %s', tgname) FROM pg_trigger WHERE NOT tgisinternal
    UNION ALL
    SELECT format('large-object %s', oid) FROM pg_largeobject_metadata
    UNION ALL
    SELECT format('database-acl %s %s %s', datname, a.grantee::regrole, a.privilege_type)
      FROM pg_database, aclexplode(coalesce(datacl, acldefault('d', datdba))) a
     WHERE datname = current_database()
    UNION ALL
    SELECT format('function-acl %s %s %s', p.oid::regprocedure, a.grantee::regrole, a.privilege_type)
      FROM pg_proc p, aclexplode(coalesce(proacl, acldefault('f', proowner))) a
     WHERE proname IN ('pg_sleep', 'pg_sleep_for', 'pg_sleep_until', 'lo_creat', 'lo_create', 'lo_from_bytea')
  ) AS s
  ORDER BY item`;

async function snapshot(): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const database of DATABASES) {
    result[database] = await withClient(connection(database), async (client) =>
      (await client.query<{ item: string }>(SNAPSHOT)).rows.map((row) => row.item),
    );
  }
  return result;
}

const OBJECT = /^(relation|type|function|trigger|large-object|schema) /;
const objects = (all: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(all).map(([db, items]) => [db, items.filter((i) => OBJECT.test(i))]));

const roleCount = () =>
  withClient(connection('postgres'), async (client) => {
    const result = await client.query('SELECT 1 FROM pg_roles WHERE rolname = ANY($1)', [ROLES]);
    return result.rowCount;
  });

const versions = (database: string) =>
  withClient(connection(database), async (client) => {
    const result = await client.query<{ version: string }>(
      'SELECT version FROM public.schema_migrations ORDER BY version',
    );
    return result.rows.map((row) => row.version);
  });

const APP_TABLES = [
  'api_tokens', 'approvals', 'audit_events', 'ops_tickets', 'rate_buckets',
  'task_steps', 'tasks', 'tenant_audit_heads', 'tenants',
];
const ANALYTICS_TABLES = ['customers', 'daily_revenue', 'orders', 'support_metrics'];

const tables = (database: string, schema: string) =>
  withClient(connection(database), async (client) => {
    const result = await client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename <> 'schema_migrations'
        ORDER BY tablename`,
      [schema],
    );
    return result.rows.map((row) => row.tablename);
  });

async function expectApplied(): Promise<void> {
  expect(await tables('gatekeeper_app', 'public')).toEqual(APP_TABLES);
  expect(await tables('gatekeeper_analytics', 'analytics')).toEqual(ANALYTICS_TABLES);
  expect(await versions('gatekeeper_analytics')).toEqual(['0001_analytics_init']);
  expect(await versions('gatekeeper_app')).toEqual(['0002_app_init', '0003_task_identity_immutable']);
}

describe('scripts/migrate.sh', () => {
  beforeAll(resetCluster);
  afterAll(resetCluster);

  it('applies, rolls back, and re-applies from the bootstrap, leaving no objects behind', async () => {
    mustMigrate('bootstrap');
    mustMigrate('bootstrap');
    const bootstrapped = await snapshot();

    mustMigrate('up');
    await expectApplied();
    expect(await roleCount()).toBe(4);
    const applied = await snapshot();

    // A second run applies nothing and changes nothing.
    const again = migrate(['up']);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain('up 000');
    expect(await snapshot()).toEqual(applied);

    mustMigrate('seed');
    mustMigrate('down', '--destroy-data');
    expect(objects(await snapshot())).toEqual(objects(bootstrapped));

    const reapplied = migrate(['up']);
    expect(reapplied.status, reapplied.stderr).toBe(0);
    expect(reapplied.stdout).toContain('up 0001_analytics_init');
    expect(reapplied.stdout).toContain('up 0002_app_init');
    expect(reapplied.stdout).toContain('up 0003_task_identity_immutable');
    await expectApplied();
    expect(await snapshot()).toEqual(applied);

    mustMigrate('down', '--destroy-data');
    mustMigrate('roles-down');
    expect(await snapshot()).toEqual(bootstrapped);
    expect(await roleCount()).toBe(0);
  });

  it('refuses down without --destroy-data', async () => {
    mustMigrate('bootstrap');
    mustMigrate('up');
    const result = migrate(['down']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--destroy-data');
    await expectApplied();
  });

  it('rolls a failed migration back completely and records nothing', async () => {
    await resetCluster();
    mustMigrate('bootstrap');
    // The fifth type of 0002 collides, after four others were created.
    await withClient(connection('gatekeeper_app'), (c) => c.query('CREATE TYPE approval_status AS ENUM ()'));
    const before = await snapshot();
    const result = migrate(['up']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('type "approval_status" already exists');
    expect((await snapshot())['gatekeeper_app']).toEqual(before['gatekeeper_app']);
    expect(await roleCount()).toBe(0);
  });

  it.each([
    ['SUPERUSER', 'ALTER ROLE gatekeeper_ro SUPERUSER'],
    ['CREATEDB', 'ALTER ROLE gatekeeper_ro CREATEDB'],
    ['CREATEROLE', 'ALTER ROLE gatekeeper_ro CREATEROLE'],
    ['REPLICATION', 'ALTER ROLE gatekeeper_ro REPLICATION'],
    ['BYPASSRLS', 'ALTER ROLE gatekeeper_ro BYPASSRLS'],
    ['a role membership', 'GRANT pg_read_all_data TO gatekeeper_ro'],
  ])('refuses to grant to a pre-existing role with %s', async (_label, strengthen) => {
    await resetCluster();
    mustMigrate('bootstrap');
    await withClient(connection('postgres'), async (client) => {
      await client.query('CREATE ROLE gatekeeper_ro LOGIN');
      await client.query(strengthen);
    });
    const result = migrate(['up']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('role gatekeeper_ro has attributes or memberships it must not have');
    // Nothing from roles.sql was kept.
    expect(await roleCount()).toBe(1);
  });

  it('never prints the password or a connection string', () => {
    const password = 'Zq7!wrong-admin-pw-91xK';
    const refused = migrate(['up'], { PGPASSWORD: password });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('password authentication failed');
    const ok = migrate(['bootstrap']);
    expect(ok.status, ok.stderr).toBe(0);
    for (const output of [refused.stdout, refused.stderr, ok.stdout, ok.stderr]) {
      expect(output).not.toContain(password);
      expect(output).not.toContain(connection('postgres').password as string);
      expect(output).not.toMatch(/postgres(ql)?:\/\//);
    }
  });

  it('requires PGHOST and PGUSER', () => {
    for (const name of ['PGHOST', 'PGUSER']) {
      const result = migrate(['up'], { [name]: '' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('PGHOST and PGUSER must be set');
    }
  });
});
