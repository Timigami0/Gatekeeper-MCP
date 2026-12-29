-- gatekeeper_app schema (docs/architecture.md, "Data model and database roles").
-- The runner wraps this file in one transaction.
CREATE TYPE ops_ticket_status AS ENUM ('OPEN','IN_REVIEW','RESOLVED','ESCALATED');
CREATE TYPE task_status AS ENUM (
  'PENDING','RUNNING','AWAITING_APPROVAL','APPROVED','REJECTED',
  'COMPLETED','HALTED_BUDGET','FAILED','CANCELLED','EXPIRED');
CREATE TYPE step_type AS ENUM ('QUERY_ANALYTICS','RECORD_FINDING','PROPOSE_ACTION');
CREATE TYPE action_type AS ENUM ('UPDATE_STATUS','EXPORT_CSV_DRYRUN');
CREATE TYPE approval_status AS ENUM ('PENDING','APPROVED','REJECTED','EXPIRED');

CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  actor_id    text NOT NULL,
  token_hash  bytea NOT NULL UNIQUE,
  scopes      text[] NOT NULL
              CHECK (scopes <@ ARRAY['read:db','write:task','read:task','read:audit']),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  UNIQUE (tenant_id, id)
);

CREATE TABLE ops_tickets (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  status      ops_ticket_status NOT NULL,
  version     integer NOT NULL CHECK (version >= 1),
  UNIQUE (tenant_id, id)
);

CREATE TABLE tasks (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES tenants (id),
  requested_by_token_id  uuid,
  requested_by_actor_id  text NOT NULL,
  idempotency_key        text NOT NULL,
  payload_hash           bytea NOT NULL,
  title                  text NOT NULL,
  description            text NOT NULL,
  acceptance_criteria    jsonb NOT NULL,
  max_steps              integer NOT NULL CHECK (max_steps BETWEEN 1 AND 20),
  max_tool_units         integer NOT NULL CHECK (max_tool_units BETWEEN 1 AND 100),
  tool_units_used        integer NOT NULL DEFAULT 0,
  status                 task_status NOT NULL DEFAULT 'PENDING',
  deadline_at            timestamptz NOT NULL,
  locked_by              text,
  lease_expires_at       timestamptz,
  attempt                integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, requested_by_token_id) REFERENCES api_tokens (tenant_id, id),
  CHECK (tool_units_used BETWEEN 0 AND max_tool_units),
  CHECK ((locked_by IS NULL) = (lease_expires_at IS NULL))
);
CREATE INDEX tasks_claimable ON tasks (status, lease_expires_at)
  WHERE status IN ('PENDING','RUNNING');

CREATE TABLE task_steps (
  task_id      uuid NOT NULL REFERENCES tasks (id),
  step_index   integer NOT NULL CHECK (step_index BETWEEN 0 AND 19),
  step_type    step_type NOT NULL,
  input        jsonb NOT NULL,
  output       jsonb,
  retry_count  integer NOT NULL DEFAULT 0 CHECK (retry_count BETWEEN 0 AND 2),
  finished_at  timestamptz,
  PRIMARY KEY (task_id, step_index)
);

CREATE TABLE approvals (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL,
  task_id              uuid NOT NULL,
  action_type          action_type NOT NULL,
  target_id            text NOT NULL,
  target_version       integer NOT NULL,
  frozen_payload_json  jsonb NOT NULL,
  payload_hash         bytea NOT NULL CHECK (octet_length(payload_hash) = 32),
  token_hash           bytea NOT NULL UNIQUE,
  status               approval_status NOT NULL DEFAULT 'PENDING',
  result_summary       jsonb,
  approved_by          text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  consumed_at          timestamptz,
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks (tenant_id, id),
  CHECK (expires_at <= created_at + interval '15 minutes'),
  CHECK (status <> 'PENDING' OR (consumed_at IS NULL AND approved_by IS NULL)),
  CHECK (status <> 'APPROVED' OR (consumed_at IS NOT NULL AND approved_by IS NOT NULL))
);
CREATE INDEX approvals_by_task ON approvals (task_id);

CREATE TABLE audit_events (
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  seq          bigint NOT NULL CHECK (seq >= 1),
  trace_id     text NOT NULL,
  actor_id     text NOT NULL,
  token_id     uuid,
  tool_name    text NOT NULL,
  args_hmac    bytea NOT NULL CHECK (octet_length(args_hmac) = 32),
  duration_ms  integer NOT NULL CHECK (duration_ms >= 0),
  outcome      text NOT NULL,
  risk_flags   text[] NOT NULL DEFAULT '{}',
  prev_hash    bytea,
  row_hash     bytea NOT NULL,
  created_at   timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, seq),
  FOREIGN KEY (tenant_id, token_id) REFERENCES api_tokens (tenant_id, id),
  CHECK ((seq = 1) = (prev_hash IS NULL))
);

CREATE TABLE tenant_audit_heads (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants (id),
  last_seq   bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  head_hash  bytea,
  CHECK ((last_seq = 0) = (head_hash IS NULL))
);

CREATE TABLE rate_buckets (
  token_id           uuid PRIMARY KEY REFERENCES api_tokens (id),
  tokens             integer NOT NULL CHECK (tokens BETWEEN 0 AND 30),
  window_started_at  timestamptz NOT NULL
);

-- A tenant always has its audit head row, so FOR UPDATE has a row to lock (DB3).
CREATE FUNCTION tenants_create_audit_head() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.tenant_audit_heads (tenant_id) VALUES (NEW.id);
  RETURN NULL;
END;
$$;

CREATE TRIGGER tenants_audit_head
  AFTER INSERT ON tenants
  FOR EACH ROW EXECUTE FUNCTION tenants_create_audit_head();

CREATE FUNCTION audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER audit_events_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();

CREATE TRIGGER audit_events_no_truncate
  BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_append_only();
