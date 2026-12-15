DO $$
BEGIN
    CREATE ROLE control_writer LOGIN PASSWORD 'local-control-writer';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

GRANT event_reader TO control_writer;

ALTER TABLE lead_events DROP CONSTRAINT IF EXISTS lead_events_outcome_check;
ALTER TABLE lead_events ADD CONSTRAINT lead_events_outcome_check CHECK (outcome IN ('started', 'succeeded', 'failed', 'cancelled'));

CREATE TABLE IF NOT EXISTS run_cancellations (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL UNIQUE,
    execution_id uuid NOT NULL,
    actor text NOT NULL,
    reason text,
    scope text NOT NULL CHECK (scope IN ('run', 'kill-switch')),
    requested_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    cleanup jsonb NOT NULL DEFAULT '{}'::jsonb,
    cleanup_completed_at timestamptz(3),
    recovered_at timestamptz(3),
    recovery_actor text,
    recovery_reason text,
    PRIMARY KEY (jira_key, run),
    CHECK (recovered_at IS NULL OR recovery_actor IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS run_artifacts (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    artifact_type text NOT NULL CHECK (artifact_type IN ('worktree', 'branch', 'pull-request')),
    artifact_key text NOT NULL,
    status text NOT NULL CHECK (status IN ('active', 'cleaned', 'marked')),
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run, artifact_type, artifact_key)
);

CREATE TABLE IF NOT EXISTS control_actions (
    action_id text PRIMARY KEY,
    action text NOT NULL CHECK (action = 'kill-switch'),
    actor text NOT NULL,
    reason text,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

GRANT SELECT ON run_cancellations TO event_reader;
GRANT SELECT, INSERT, UPDATE ON run_cancellations TO event_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON run_cancellations TO control_writer;

GRANT SELECT ON run_artifacts TO event_reader;
GRANT SELECT, INSERT, UPDATE ON run_artifacts TO event_writer;
GRANT SELECT, INSERT, UPDATE ON run_artifacts TO control_writer;

GRANT SELECT ON control_actions TO event_reader;
GRANT SELECT ON control_actions TO event_writer;
GRANT SELECT, INSERT ON control_actions TO control_writer;
