-- Creates the two databases (proposal). Run by the database administrator against a
-- maintenance database, outside any transaction: scripts/migrate.sh bootstrap
SELECT 'CREATE DATABASE gatekeeper_analytics'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'gatekeeper_analytics') \gexec
SELECT 'CREATE DATABASE gatekeeper_app'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'gatekeeper_app') \gexec
