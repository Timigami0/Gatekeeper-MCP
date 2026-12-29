-- Undoes db/roles.sql: scripts/migrate.sh roles-down
-- Revokes the grants, restores the PostgreSQL default PUBLIC privileges that roles.sql
-- revoked, and drops the four roles. DROP ROLE fails, leaving the role in place, if
-- another database in the cluster still depends on it.

\connect gatekeeper_app
BEGIN;
REVOKE ALL ON ALL TABLES IN SCHEMA public
  FROM gatekeeper_ro, gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;
REVOKE ALL ON SCHEMA public FROM gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;
GRANT USAGE ON SCHEMA public TO PUBLIC;
REVOKE ALL ON DATABASE gatekeeper_app
  FROM gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;
GRANT CONNECT, TEMPORARY ON DATABASE gatekeeper_app TO PUBLIC;
COMMIT;

\connect gatekeeper_analytics
BEGIN;
DO $$
BEGIN
  IF to_regnamespace('analytics') IS NOT NULL THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA analytics FROM gatekeeper_ro;
    REVOKE ALL ON SCHEMA analytics FROM gatekeeper_ro;
  END IF;
END;
$$;
GRANT EXECUTE ON FUNCTION
  pg_catalog.pg_sleep(double precision),
  pg_catalog.pg_sleep_for(interval),
  pg_catalog.pg_sleep_until(timestamptz),
  pg_catalog.lo_creat(integer),
  pg_catalog.lo_create(oid),
  pg_catalog.lo_from_bytea(oid, bytea)
  TO PUBLIC;
REVOKE ALL ON DATABASE gatekeeper_analytics FROM gatekeeper_ro;
GRANT CONNECT, TEMPORARY ON DATABASE gatekeeper_analytics TO PUBLIC;
DROP ROLE gatekeeper_ro, gatekeeper_app_rw, gatekeeper_approver, gatekeeper_token_admin;
COMMIT;
