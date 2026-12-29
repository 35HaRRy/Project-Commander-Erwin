-- 043: Durable intake holds, emergency pause checkpoints, child propagation, and queued intake

ALTER TABLE control_actions DROP CONSTRAINT IF EXISTS control_actions_action_check;
ALTER TABLE control_actions
    ADD CONSTRAINT control_actions_action_check
    CHECK (action IN (
        'kill-switch',
        'subscription-connect',
        'subscription-sign-in',
        'subscription-sign-out',
        'subscription-disconnect',
        'subscription-remove',
        'pause-intake',
        'emergency-pause',
        'emergency-stop',
        'resume'
    ));

CREATE TABLE IF NOT EXISTS control_holds (
    scope text NOT NULL CHECK (scope IN ('global', 'project')),
    scope_key text NOT NULL,
    hold_type text NOT NULL CHECK (hold_type IN ('pause-intake', 'emergency-pause', 'emergency-stop')),
    status text NOT NULL CHECK (status IN ('active', 'pausing', 'paused', 'lifted')),
    actor text NOT NULL,
    reason text,
    activated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    paused_at timestamptz(3),
    lifted_at timestamptz(3),
    lifted_by text,
    lift_reason text,
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (scope, scope_key),
    CHECK ((scope = 'global' AND scope_key = 'global') OR (scope = 'project' AND scope_key <> 'global'))
);

CREATE TABLE IF NOT EXISTS control_hold_events (
    event_id bigserial PRIMARY KEY,
    scope text NOT NULL CHECK (scope IN ('global', 'project')),
    scope_key text NOT NULL,
    control_action text NOT NULL CHECK (control_action IN ('pause-intake', 'emergency-pause', 'emergency-stop', 'resume', 'drain-completed')),
    actor text NOT NULL,
    reason text,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS control_hold_events_scope_created_idx
    ON control_hold_events (scope, scope_key, created_at DESC);

CREATE TABLE IF NOT EXISTS paused_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    project_key text NOT NULL,
    workflow_id text NOT NULL,
    execution_id text,
    hold_scope text NOT NULL CHECK (hold_scope IN ('global', 'project')),
    hold_scope_key text NOT NULL,
    status text NOT NULL CHECK (status IN ('pausing', 'paused', 'resumed', 'restarted')),
    checkpoint_step text,
    checkpoint_step_number integer,
    checkpoint_detail text,
    paused_by text NOT NULL,
    pause_reason text,
    requested_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    paused_at timestamptz(3),
    resumed_at timestamptz(3),
    resumed_by text,
    resume_choice text CHECK (resume_choice IS NULL OR resume_choice IN ('resume-from-checkpoint', 'restart-from-plan', 'restart-from-beginning', 'keep-paused')),
    restarted_run integer CHECK (restarted_run IS NULL OR restarted_run > 0),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run)
);

CREATE INDEX IF NOT EXISTS paused_runs_status_project_idx
    ON paused_runs (status, project_key);

CREATE TABLE IF NOT EXISTS paused_run_children (
    parent_jira_key text NOT NULL,
    parent_run integer NOT NULL CHECK (parent_run > 0),
    child_workflow_id text NOT NULL,
    subtask_id text NOT NULL,
    status text NOT NULL CHECK (status IN ('pausing', 'paused', 'resumed')),
    checkpoint_detail text,
    requested_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    paused_at timestamptz(3),
    resumed_at timestamptz(3),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (parent_jira_key, parent_run, child_workflow_id)
);

CREATE INDEX IF NOT EXISTS paused_run_children_parent_status_idx
    ON paused_run_children (parent_jira_key, parent_run, status);

CREATE TABLE IF NOT EXISTS intake_hold_queue (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    project_key text NOT NULL,
    source text NOT NULL CHECK (source IN ('jira-webhook', 'jira-reconciliation', 'simulated-run', 'scheduler')),
    priority text NOT NULL DEFAULT 'medium',
    priority_rank integer NOT NULL DEFAULT 2,
    blocked_by text[] NOT NULL DEFAULT '{}'::text[],
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL CHECK (status IN ('queued', 'admitted', 'deferred', 'skipped-cancelled', 'skipped-ineligible')),
    hold_reason text NOT NULL,
    last_eligibility_reason text,
    enqueued_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    admitted_at timestamptz(3),
    admitted_workflow_id text,
    admitted_execution_id text,
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run)
);

CREATE INDEX IF NOT EXISTS intake_hold_queue_status_priority_idx
    ON intake_hold_queue (status, priority_rank ASC, enqueued_at ASC);

GRANT SELECT ON control_holds TO event_reader;
GRANT SELECT, INSERT, UPDATE ON control_holds TO event_writer;
GRANT SELECT, INSERT, UPDATE ON control_holds TO control_writer;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_writer') THEN
        GRANT SELECT ON control_holds TO maintenance_writer;
    END IF;
END
$$;

GRANT SELECT ON control_hold_events TO event_reader;
GRANT SELECT, INSERT ON control_hold_events TO event_writer;
GRANT SELECT, INSERT ON control_hold_events TO control_writer;
GRANT USAGE, SELECT ON SEQUENCE control_hold_events_event_id_seq TO event_writer;
GRANT USAGE, SELECT ON SEQUENCE control_hold_events_event_id_seq TO control_writer;

GRANT SELECT ON paused_runs TO event_reader;
GRANT SELECT, INSERT, UPDATE ON paused_runs TO event_writer;
GRANT SELECT, INSERT, UPDATE ON paused_runs TO control_writer;

GRANT SELECT ON paused_run_children TO event_reader;
GRANT SELECT, INSERT, UPDATE ON paused_run_children TO event_writer;
GRANT SELECT, INSERT, UPDATE ON paused_run_children TO control_writer;

GRANT SELECT ON intake_hold_queue TO event_reader;
GRANT SELECT, INSERT, UPDATE ON intake_hold_queue TO event_writer;
GRANT SELECT, INSERT, UPDATE ON intake_hold_queue TO control_writer;
