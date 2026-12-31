-- Roles, CONNECT rights, grants, and role settings. No passwords: the administrator sets
-- them outside this repository (for example with psql \password).
-- Applied by `scripts/migrate.sh up` after the migrations; safe to re-run.
-- Run by the database administrator, who owns all objects; no runtime uses that account.
--
-- Undo: `scripts/migrate.sh roles-down` (db/roles.undo.sql).

-- First, so that nothing is granted on a database that fails it. gatekeeper_analytics must
-- compare text byte by byte: under a linguistic collation one comparison can run for many
-- seconds, past statement_timeout. The gateway repeats this check (src/db/collationCheck.ts).
\connect gatekeeper_analytics
DO $$
BEGIN
  -- The provider as well: an ICU database can report datcollate 'C'.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database
                  WHERE datname = pg_catalog.current_database()
                    AND datlocprovider = 'c'
                    AND datcollate IN ('C', 'POSIX')) THEN
    RAISE EXCEPTION 'ANALYTICS_COLLATION_UNSAFE: gatekeeper_analytics must use the libc provider with collation C or POSIX';
  END IF;
  -- Provider 'd' is the database default, checked above.
  IF EXISTS (SELECT 1
               FROM pg_catalog.pg_attribute a
               JOIN pg_catalog.pg_collation l ON l.oid = a.attcollation
              WHERE a.attrelid = ANY (ARRAY['analytics.customers', 'analytics.orders',
                      'analytics.support_metrics', 'analytics.daily_revenue']::pg_catalog.regclass[])
                AND a.attnum > 0 AND NOT a.attisdropped
                AND NOT (l.collprovider = 'd' OR (l.collprovider = 'c' AND l.collcollate IN ('C', 'POSIX')))) THEN
    RAISE EXCEPTION 'ANALYTICS_COLLATION_UNSAFE: a column of an analytics table has a collation other than C or POSIX';
  END IF;
END;
$$;

\connect gatekeeper_app
BEGIN;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['gatekeeper_ro','gatekeeper_app_rw','gatekeeper_approver','gatekeeper_token_admin'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I LOGIN', r);
    END IF;
    -- Fail closed on a pre-existing role that is stronger than it may be.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r
                 AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
       OR EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.member
                   WHERE g.rolname = r) THEN
      RAISE EXCEPTION 'role % has attributes or memberships it must not have', r;
    END IF;
  END LOOP;
END;
$$;

-- CONNECT and TEMPORARY.
REVOKE ALL ON DATABASE gatekeeper_app
  FROM PUBLIC, gatekeeper_ro, gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;
GRANT CONNECT ON DATABASE gatekeeper_app TO gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;

REVOKE ALL ON DATABASE gatekeeper_analytics
  FROM PUBLIC, gatekeeper_ro, gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;
GRANT CONNECT ON DATABASE gatekeeper_analytics TO gatekeeper_ro;

-- Start from nothing so a re-run removes grants that are no longer listed.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public
  FROM PUBLIC, gatekeeper_ro, gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;
GRANT USAGE ON SCHEMA public TO gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;

-- gatekeeper_app_rw
GRANT SELECT ON tenants, api_tokens, ops_tickets TO gatekeeper_app_rw;
GRANT SELECT, INSERT, UPDATE ON tasks, task_steps, rate_buckets TO gatekeeper_app_rw;
GRANT SELECT ON approvals TO gatekeeper_app_rw;
GRANT INSERT (id, tenant_id, task_id, action_type, target_id, target_version,
              frozen_payload_json, payload_hash, token_hash, result_summary)
  ON approvals TO gatekeeper_app_rw;
GRANT SELECT, INSERT ON audit_events TO gatekeeper_app_rw;
GRANT SELECT, UPDATE ON tenant_audit_heads TO gatekeeper_app_rw;

-- gatekeeper_approver
GRANT SELECT ON tenants, api_tokens, ops_tickets, tasks, task_steps, approvals
  TO gatekeeper_approver;
GRANT UPDATE (status, version) ON ops_tickets TO gatekeeper_approver;
GRANT UPDATE (status) ON tasks TO gatekeeper_approver;
GRANT UPDATE (status, consumed_at, approved_by) ON approvals TO gatekeeper_approver;
GRANT INSERT ON audit_events TO gatekeeper_approver;
GRANT SELECT, INSERT ON tenant_audit_heads TO gatekeeper_approver;
GRANT UPDATE (last_seq, head_hash) ON tenant_audit_heads TO gatekeeper_approver;

-- gatekeeper_token_admin
GRANT SELECT ON tenants, api_tokens TO gatekeeper_token_admin;
GRANT INSERT ON api_tokens TO gatekeeper_token_admin;
GRANT UPDATE (revoked_at) ON api_tokens TO gatekeeper_token_admin;
-- token:create and token:revoke are audited: append a row and advance the chain head.
GRANT INSERT ON audit_events TO gatekeeper_token_admin;
GRANT SELECT ON tenant_audit_heads TO gatekeeper_token_admin;
GRANT UPDATE (last_seq, head_hash) ON tenant_audit_heads TO gatekeeper_token_admin;

COMMIT;

\connect gatekeeper_analytics
BEGIN;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA analytics FROM PUBLIC, gatekeeper_ro;
GRANT USAGE ON SCHEMA analytics TO gatekeeper_ro;
GRANT SELECT ON analytics.customers, analytics.orders, analytics.support_metrics,
                analytics.daily_revenue TO gatekeeper_ro;

-- Sleeping ties up a connection. Large-object creation is a write that needs no grant.
REVOKE EXECUTE ON FUNCTION
  pg_catalog.pg_sleep(double precision),
  pg_catalog.pg_sleep_for(interval),
  pg_catalog.pg_sleep_until(timestamptz),
  pg_catalog.lo_creat(integer),
  pg_catalog.lo_create(oid),
  pg_catalog.lo_from_bytea(oid, bytea)
  FROM PUBLIC;

-- A REVOKE by a non-owner only warns and changes nothing, so check the outcome.
DO $$
BEGIN
  IF has_function_privilege('gatekeeper_ro', 'pg_catalog.pg_sleep(double precision)', 'EXECUTE')
     OR has_function_privilege('gatekeeper_ro', 'pg_catalog.pg_sleep_for(interval)', 'EXECUTE')
     OR has_function_privilege('gatekeeper_ro', 'pg_catalog.pg_sleep_until(timestamptz)', 'EXECUTE')
     OR has_function_privilege('gatekeeper_ro', 'pg_catalog.lo_creat(integer)', 'EXECUTE')
     OR has_function_privilege('gatekeeper_ro', 'pg_catalog.lo_create(oid)', 'EXECUTE')
     OR has_function_privilege('gatekeeper_ro', 'pg_catalog.lo_from_bytea(oid, bytea)', 'EXECUTE') THEN
    RAISE EXCEPTION 'function EXECUTE was not revoked: run as the owner of the pg_catalog functions';
  END IF;
  IF has_database_privilege('gatekeeper_ro', 'gatekeeper_app', 'CONNECT')
     OR has_database_privilege('gatekeeper_app_rw', 'gatekeeper_analytics', 'CONNECT')
     OR has_database_privilege('gatekeeper_approver', 'gatekeeper_analytics', 'CONNECT')
     OR has_database_privilege('gatekeeper_token_admin', 'gatekeeper_analytics', 'CONNECT') THEN
    RAISE EXCEPTION 'CONNECT was not revoked: run as the owner of the databases';
  END IF;
END;
$$;

-- Defaults at connection start. A session can override them: not an authorization control.
ALTER ROLE gatekeeper_ro SET statement_timeout = '3000ms';
ALTER ROLE gatekeeper_ro SET lock_timeout = '1000ms';
ALTER ROLE gatekeeper_ro SET idle_in_transaction_session_timeout = '5000ms';
ALTER ROLE gatekeeper_ro SET search_path = analytics;
-- Per sort or hash node, not per session: not a memory limit. Parallel workers would each
-- have their own.
ALTER ROLE gatekeeper_ro SET work_mem = '4MB';
ALTER ROLE gatekeeper_ro SET max_parallel_workers_per_gather = 0;
-- A hash join whose keys repeat holds its whole inner side, past work_mem. Merge and
-- nested loop joins spill to disk instead. This is a planner preference, not a prohibition.
ALTER ROLE gatekeeper_ro SET enable_hashjoin = off;
-- Unlike those above, only a superuser can change this one, so the session cannot lift it.
-- It bounds the disk that the sorts and hashes of one session can use.
ALTER ROLE gatekeeper_ro SET temp_file_limit = '16MB';

COMMIT;
