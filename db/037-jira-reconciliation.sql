CREATE TABLE IF NOT EXISTS jira_reconciliation_runs (
    reconciliation_id uuid PRIMARY KEY,
    schedule_id text,
    workflow_id text,
    trigger text NOT NULL CHECK (length(trim(trigger)) BETWEEN 1 AND 120),
    started_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz(3),
    status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
    summary jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(summary) = 'object'),
    error_message text
);

CREATE INDEX IF NOT EXISTS jira_reconciliation_runs_started_at
    ON jira_reconciliation_runs (started_at DESC);

CREATE TABLE IF NOT EXISTS jira_reconciliation_actions (
    action_id bigserial PRIMARY KEY,
    reconciliation_id uuid NOT NULL REFERENCES jira_reconciliation_runs (reconciliation_id) ON DELETE CASCADE,
    project_key text NOT NULL,
    jira_key text NOT NULL,
    run integer CHECK (run IS NULL OR run > 0),
    action text NOT NULL CHECK (action IN (
        'intake-started',
        'status-corrected',
        'jira-cancel-synced',
        'description-edit-synced',
        'skipped-project-not-ready',
        'skipped-disengaged',
        'skipped-cancelled',
        'skipped-ineligible',
        'already-in-sync'
    )),
    detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
    occurred_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS jira_reconciliation_actions_run_id
    ON jira_reconciliation_actions (reconciliation_id, action_id);

CREATE TABLE IF NOT EXISTS run_workflow_versions (
    jira_key text NOT NULL CHECK (jira_key ~ '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$'),
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    workflow_version text NOT NULL CHECK (length(trim(workflow_version)) BETWEEN 1 AND 128),
    patch_id text,
    build_id text,
    initial_description_sha256 text,
    recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run, execution_id)
);

GRANT SELECT, INSERT, UPDATE ON jira_reconciliation_runs, jira_reconciliation_actions, run_workflow_versions TO control_writer;
GRANT USAGE, SELECT ON SEQUENCE jira_reconciliation_actions_action_id_seq TO control_writer;
GRANT SELECT, INSERT, UPDATE ON run_workflow_versions TO event_writer;
GRANT SELECT ON jira_reconciliation_runs, jira_reconciliation_actions, run_workflow_versions TO event_reader;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_writer') THEN
        GRANT SELECT, INSERT, UPDATE ON jira_reconciliation_runs, jira_reconciliation_actions, run_workflow_versions TO maintenance_writer;
        GRANT USAGE, SELECT ON SEQUENCE jira_reconciliation_actions_action_id_seq TO maintenance_writer;
        GRANT SELECT ON project_lifecycle, jira_runs, run_cancellations, lead_events,
            run_recovery_checkpoints, run_recovery_events, jira_task_reopens,
            human_decisions, human_decision_requests, post_merge_runs, task_plans TO maintenance_writer;
        GRANT INSERT, UPDATE (comment_reserved) ON jira_runs TO maintenance_writer;
        GRANT SELECT, INSERT, UPDATE ON lead_dispatches, run_cancellations, run_recovery_events TO maintenance_writer;
        GRANT USAGE, SELECT ON SEQUENCE run_recovery_events_event_id_seq TO maintenance_writer;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_reader') THEN
        GRANT SELECT ON jira_reconciliation_runs, jira_reconciliation_actions, run_workflow_versions,
            project_lifecycle, jira_runs, run_cancellations, lead_events,
            run_recovery_checkpoints, run_recovery_events, jira_task_reopens,
            human_decisions, human_decision_requests, post_merge_runs, task_plans TO maintenance_reader;
    END IF;
END $$;
