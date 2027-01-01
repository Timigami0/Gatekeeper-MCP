-- Removes the immutability trigger only: no data is lost. Afterwards gatekeeper_app_rw, which
-- holds UPDATE on tasks, can again repoint a task's requester or tenant; npm run approve and
-- the runner still require the requester token row to match the task's three columns.
DROP TRIGGER tasks_identity_immutable ON tasks;
DROP FUNCTION tasks_identity_immutable();
