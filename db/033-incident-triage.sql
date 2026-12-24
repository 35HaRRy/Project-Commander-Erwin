CREATE TABLE IF NOT EXISTS incident_triage_runs (
  incident_id uuid PRIMARY KEY,
  project_key text NOT NULL CHECK (project_key ~ '^[A-Z][A-Z0-9_]{1,19}$'),
  signal_id text NOT NULL CHECK (length(trim(signal_id)) BETWEEN 1 AND 200),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  service text NOT NULL CHECK (length(trim(service)) BETWEEN 1 AND 200),
  environment text NOT NULL CHECK (length(trim(environment)) BETWEEN 1 AND 100),
  severity text NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  urgent boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('investigating', 'proposed', 'duplicate', 'create-uncertain', 'failed')),
  signal jsonb NOT NULL CHECK (jsonb_typeof(signal) = 'object'),
  root_cause_summary text CHECK (root_cause_summary IS NULL OR length(root_cause_summary) <= 10000),
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(evidence) = 'array'),
  permission_audit jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(permission_audit) = 'array'),
  denied_write_count integer NOT NULL DEFAULT 0 CHECK (denied_write_count >= 0),
  proposal_status text CHECK (proposal_status IS NULL OR proposal_status IN ('created', 'existing', 'create-uncertain')),
  proposed_task_key text CHECK (proposed_task_key IS NULL OR proposed_task_key ~ '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$'),
  proposed_task_url text CHECK (proposed_task_url IS NULL OR length(proposed_task_url) <= 2000),
  proposed_task_status text CHECK (proposed_task_status IS NULL OR length(proposed_task_status) <= 100),
  proposed_task_labels jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(proposed_task_labels) = 'array'),
  urgent_slack_notified_at timestamptz(3),
  urgent_slack_detail text CHECK (urgent_slack_detail IS NULL OR length(urgent_slack_detail) <= 2000),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 10000),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX IF NOT EXISTS incident_triage_runs_project_signal_uidx
  ON incident_triage_runs (project_key, signal_id);

CREATE INDEX IF NOT EXISTS incident_triage_runs_project_fingerprint_idx
  ON incident_triage_runs (project_key, fingerprint, created_at DESC);

GRANT SELECT, INSERT, UPDATE ON incident_triage_runs TO event_writer;
GRANT SELECT, INSERT, UPDATE ON incident_triage_runs TO control_writer;
GRANT SELECT ON incident_triage_runs TO event_reader;
