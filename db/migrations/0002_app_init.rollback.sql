-- DESTROYS tokens, approvals, and the audit chain. Export anything to keep first.
-- No CASCADE: an unexpected object stops the rollback. Needs the administrator account.
DROP TABLE rate_buckets;
DROP TABLE tenant_audit_heads;
DROP TABLE audit_events;
DROP TABLE approvals;
DROP TABLE task_steps;
DROP TABLE tasks;
DROP TABLE ops_tickets;
DROP TABLE api_tokens;
DROP TABLE tenants;
DROP FUNCTION audit_events_append_only();
DROP FUNCTION tenants_create_audit_head();
DROP TYPE approval_status;
DROP TYPE action_type;
DROP TYPE step_type;
DROP TYPE task_status;
DROP TYPE ops_ticket_status;
