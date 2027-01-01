-- gatekeeper_app: who asked for a task, and for which tenant, never changes. Approval and the
-- runner recheck that requester, so repointing it would borrow another token's authority.
-- A trigger, so that it holds for every role, whatever it is granted. ENABLE ALWAYS: also
-- under session_replication_role = replica. The object owner can still drop or disable it.
-- The runner wraps this file in one transaction.
CREATE FUNCTION tasks_identity_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the requester and tenant of a task are immutable'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER tasks_identity_immutable
  BEFORE UPDATE ON tasks
  FOR EACH ROW
  WHEN (OLD.requested_by_token_id IS DISTINCT FROM NEW.requested_by_token_id
     OR OLD.requested_by_actor_id IS DISTINCT FROM NEW.requested_by_actor_id
     OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id)
  EXECUTE FUNCTION tasks_identity_immutable();

ALTER TABLE tasks ENABLE ALWAYS TRIGGER tasks_identity_immutable;
