-- An activity ID can repeat on a new Temporal execution of the same Run.
-- Keep incidents (and their notification generations) execution-specific.
DROP INDEX IF EXISTS stuck_work_incidents_active_once;
CREATE UNIQUE INDEX stuck_work_incidents_active_once
  ON stuck_work_incidents (jira_key, run, workflow_id, execution_id, step, activity_id)
  WHERE status = 'alerting';

-- Durable reservation and delivery evidence for cross-replica background work.
CREATE TABLE background_notifications (
  notification_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key text NOT NULL UNIQUE CHECK (length(event_key) BETWEEN 1 AND 300),
  kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 100),
  scope_key text NOT NULL CHECK (length(scope_key) BETWEEN 1 AND 300),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivering','delivered','uncertain','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  cancel_if_unsent boolean NOT NULL DEFAULT false,
  available_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  claimed_until timestamptz(3),
  claim_token uuid,
  last_error text CHECK (last_error IN ('rejected','delivery-uncertain','worker-interrupted')),
  delivered_at timestamptz(3),
  reconciled_by text,
  reconciled_at timestamptz(3),
  reconciliation_reason text CHECK (length(reconciliation_reason) <= 1000),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX background_notifications_pending_idx ON background_notifications (kind, available_at, created_at) WHERE state = 'pending';
CREATE INDEX background_notifications_claim_idx ON background_notifications (kind, claimed_until) WHERE state = 'delivering';
CREATE INDEX background_notifications_scope_idx ON background_notifications (kind, scope_key, created_at);
GRANT SELECT, INSERT, UPDATE ON background_notifications TO control_writer, maintenance_writer;
GRANT SELECT ON background_notifications TO maintenance_reader;
-- The maintenance worker reuses the existing control-plane scheduler and cancellation
-- dispatch hooks; grant only the missing reads/writes, not control_writer membership.
GRANT SELECT, INSERT, UPDATE ON stuck_work_incidents TO maintenance_writer;
GRANT SELECT ON provider_capacity_steps, run_artifacts TO maintenance_writer;
