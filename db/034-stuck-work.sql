CREATE TABLE IF NOT EXISTS stuck_work_incidents (
  incident_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  jira_key text NOT NULL CHECK (jira_key ~ '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$'),
  run integer NOT NULL CHECK (run >= 1),
  workflow_id text NOT NULL CHECK (length(trim(workflow_id)) BETWEEN 1 AND 300),
  execution_id text NOT NULL CHECK (length(trim(execution_id)) BETWEEN 1 AND 200),
  step text NOT NULL CHECK (length(trim(step)) BETWEEN 1 AND 100),
  activity_id text NOT NULL CHECK (length(trim(activity_id)) BETWEEN 1 AND 200),
  activity_type text NOT NULL CHECK (length(trim(activity_type)) BETWEEN 1 AND 200),
  status text NOT NULL CHECK (status IN ('alerting', 'recovered')),
  reason text NOT NULL CHECK (reason IN ('delayed-heartbeat', 'heartbeat-timeout', 'elapsed-timeout')),
  last_heartbeat_at timestamptz(3),
  activity_started_at timestamptz(3) NOT NULL,
  heartbeat_age_ms bigint NOT NULL CHECK (heartbeat_age_ms >= 0),
  elapsed_ms bigint NOT NULL CHECK (elapsed_ms >= 0),
  first_detected_at timestamptz(3) NOT NULL,
  last_evaluated_at timestamptz(3) NOT NULL,
  last_alerted_at timestamptz(3),
  alert_count integer NOT NULL DEFAULT 0 CHECK (alert_count >= 0),
  suppressed_count integer NOT NULL DEFAULT 0 CHECK (suppressed_count >= 0),
  recovered_at timestamptz(3),
  recovery_detail text CHECK (recovery_detail IS NULL OR length(recovery_detail) <= 2000),
  diagnostic_links jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(diagnostic_links) = 'object'),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 4000),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX IF NOT EXISTS stuck_work_incidents_active_once
  ON stuck_work_incidents (jira_key, run, workflow_id, step, activity_id)
  WHERE status = 'alerting';

CREATE INDEX IF NOT EXISTS stuck_work_incidents_run_idx
  ON stuck_work_incidents (jira_key, run, updated_at DESC);

CREATE INDEX IF NOT EXISTS stuck_work_incidents_status_idx
  ON stuck_work_incidents (status, updated_at DESC);

GRANT SELECT, INSERT, UPDATE ON stuck_work_incidents TO event_writer;
GRANT SELECT, INSERT, UPDATE ON stuck_work_incidents TO control_writer;
GRANT SELECT ON stuck_work_incidents TO event_reader;
