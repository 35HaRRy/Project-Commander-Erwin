-- Ephemeral authorization leases for host-mediated ACP operations. Decision
-- evidence remains in the existing append-only human_decisions tables.
CREATE TABLE tool_permission_requests (
  jira_key text NOT NULL,
  run integer NOT NULL CHECK (run > 0),
  execution_id uuid NOT NULL,
  workflow_id text NOT NULL,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
  role text NOT NULL CHECK (role IN ('planner','implementer','reviewer','test-writer')),
  step_number integer NOT NULL CHECK (step_number > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','consumed','closed')),
  expires_at timestamptz NOT NULL,
  live_until timestamptz NOT NULL,
  PRIMARY KEY (execution_id, revision)
);
CREATE INDEX tool_permission_requests_pending_idx ON tool_permission_requests (jira_key, run, execution_id, expires_at) WHERE status = 'pending';
GRANT SELECT, INSERT ON tool_permission_requests TO event_writer;
GRANT UPDATE (status, live_until) ON tool_permission_requests TO event_writer;
GRANT SELECT ON tool_permission_requests TO event_reader, control_writer;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_reader') THEN
    GRANT SELECT ON tool_permission_requests TO maintenance_reader;
  END IF;
END $$;
