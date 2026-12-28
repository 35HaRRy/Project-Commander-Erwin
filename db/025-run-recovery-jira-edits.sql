CREATE TABLE IF NOT EXISTS run_recovery_checkpoints (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    checkpoint_id text NOT NULL,
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('budget-block', 'failed-step', 'blocked-step')),
    step_number smallint NOT NULL CHECK (step_number BETWEEN 1 AND 11),
    step text NOT NULL,
    status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'resolved')),
    detail text NOT NULL,
    required_budget_increase_micros bigint CHECK (required_budget_increase_micros IS NULL OR required_budget_increase_micros > 0),
    resolved_command text CHECK (resolved_command IS NULL OR resolved_command IN ('continue', 'restart-from-plan', 'cancel')),
    resolved_by text,
    resolved_channel text CHECK (resolved_channel IS NULL OR resolved_channel IN ('slack', 'jira', 'api')),
    resolved_at timestamptz(3),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run, checkpoint_id),
    CHECK ((status = 'waiting' AND resolved_command IS NULL AND resolved_at IS NULL)
        OR (status = 'resolved' AND resolved_command IS NOT NULL AND resolved_by IS NOT NULL AND resolved_channel IS NOT NULL AND resolved_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS run_recovery_commands (
    command_id text PRIMARY KEY,
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    checkpoint_id text,
    command text NOT NULL CHECK (command IN ('continue', 'restart-from-plan', 'cancel')),
    actor text NOT NULL,
    channel text NOT NULL CHECK (channel IN ('slack', 'jira', 'api')),
    outcome text NOT NULL CHECK (outcome IN ('accepted', 'duplicate', 'stale', 'invalid')),
    budget_decision_id text,
    detail text NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS run_recovery_events (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    event_type text NOT NULL CHECK (event_type IN (
        'checkpoint-opened',
        'checkpoint-resolved',
        'budget-approved-via-continue',
        'replan-queued',
        'replan-executed',
        'jira-cancel-received',
        'jira-reopen-allocated',
        'jira-recovery-unauthorized'
    )),
    step_number smallint CHECK (step_number IS NULL OR step_number BETWEEN 1 AND 11),
    step text,
    actor text NOT NULL,
    channel text NOT NULL CHECK (channel IN ('slack', 'jira', 'api', 'workflow')),
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    occurred_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS jira_task_reopens (
    reopen_event_id text PRIMARY KEY,
    jira_key text NOT NULL,
    previous_run integer NOT NULL CHECK (previous_run >= 0),
    allocated_run integer NOT NULL CHECK (allocated_run > 0),
    from_status text NOT NULL,
    to_status text NOT NULL,
    actor text NOT NULL,
    occurred_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (jira_key, allocated_run),
    UNIQUE (jira_key, previous_run)
);

CREATE INDEX IF NOT EXISTS run_recovery_checkpoints_run ON run_recovery_checkpoints (jira_key, run, created_at);
CREATE INDEX IF NOT EXISTS run_recovery_commands_run ON run_recovery_commands (jira_key, run, created_at);
CREATE INDEX IF NOT EXISTS run_recovery_events_run ON run_recovery_events (jira_key, run, occurred_at);
CREATE INDEX IF NOT EXISTS jira_task_reopens_key ON jira_task_reopens (jira_key, allocated_run);

GRANT SELECT ON run_recovery_checkpoints TO event_reader;
GRANT SELECT, INSERT ON run_recovery_checkpoints TO event_writer;
GRANT UPDATE (status, resolved_command, resolved_by, resolved_channel, resolved_at) ON run_recovery_checkpoints TO event_writer;

GRANT SELECT ON run_recovery_commands TO event_reader;
GRANT SELECT, INSERT ON run_recovery_commands TO event_writer;
GRANT SELECT, INSERT ON run_recovery_commands TO control_writer;

GRANT SELECT ON run_recovery_events TO event_reader;
GRANT SELECT, INSERT ON run_recovery_events TO event_writer;
GRANT SELECT, INSERT ON run_recovery_events TO control_writer;

GRANT SELECT ON jira_task_reopens TO event_reader;
GRANT SELECT ON jira_task_reopens TO event_writer;
GRANT SELECT, INSERT ON jira_task_reopens TO control_writer;

GRANT UPDATE (
    workflow_id,
    execution_id,
    planner_agent,
    planner_mode,
    plan_sha256,
    plan,
    applied_standards,
    clarity,
    write_scope,
    created_at
) ON task_plans TO event_writer;

ALTER TABLE step_budget_reservations
    ADD COLUMN IF NOT EXISTS attempt integer NOT NULL DEFAULT 1 CHECK (attempt > 0);
ALTER TABLE step_budget_reservations
    DROP CONSTRAINT IF EXISTS step_budget_reservations_jira_key_run_step_number_key;
ALTER TABLE step_budget_reservations
    ADD CONSTRAINT step_budget_reservations_jira_key_run_step_number_attempt_key
    UNIQUE (jira_key, run, step_number, attempt);

GRANT UPDATE (plan_sha256) ON implementation_runs TO event_writer;

ALTER TABLE subagent_execution_runs
    ADD COLUMN IF NOT EXISTS generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0);
ALTER TABLE subagent_child_runs
    ADD COLUMN IF NOT EXISTS generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0);
ALTER TABLE subagent_child_runs
    DROP CONSTRAINT IF EXISTS subagent_child_runs_jira_key_run_fkey;
ALTER TABLE subagent_child_runs
    DROP CONSTRAINT IF EXISTS subagent_child_runs_pkey;
ALTER TABLE subagent_execution_runs
    DROP CONSTRAINT IF EXISTS subagent_execution_runs_pkey;
ALTER TABLE subagent_execution_runs
    ADD CONSTRAINT subagent_execution_runs_pkey PRIMARY KEY (jira_key, run, generation);
ALTER TABLE subagent_child_runs
    ADD CONSTRAINT subagent_child_runs_pkey PRIMARY KEY (jira_key, run, generation, subtask_id);
ALTER TABLE subagent_child_runs
    ADD CONSTRAINT subagent_child_runs_jira_key_run_generation_fkey
    FOREIGN KEY (jira_key, run, generation)
    REFERENCES subagent_execution_runs (jira_key, run, generation);
