CREATE TABLE subagent_execution_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    mode text NOT NULL CHECK (mode = 'subagent-driven'),
    reasons jsonb NOT NULL CHECK (jsonb_typeof(reasons) = 'array'),
    parent_budget_micros bigint NOT NULL CHECK (parent_budget_micros > 0),
    total_estimated_cost_micros bigint NOT NULL CHECK (total_estimated_cost_micros > 0),
    schedule jsonb NOT NULL CHECK (jsonb_typeof(schedule) = 'object'),
    status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    detail text CHECK (detail IS NULL OR length(detail) BETWEEN 1 AND 2000),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz(3),
    PRIMARY KEY (jira_key, run),
    CHECK (total_estimated_cost_micros <= parent_budget_micros),
    CHECK ((status = 'running' AND completed_at IS NULL) OR status <> 'running'),
    CHECK ((status IN ('succeeded', 'failed') AND detail IS NOT NULL) OR status = 'running')
);

CREATE TABLE subagent_child_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    subtask_id text NOT NULL CHECK (length(subtask_id) BETWEEN 1 AND 100),
    ordinal integer NOT NULL CHECK (ordinal > 0),
    group_number integer NOT NULL CHECK (group_number >= 0),
    child_workflow_id text,
    child_execution_id uuid,
    files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'array'),
    module text,
    depends_on jsonb NOT NULL CHECK (jsonb_typeof(depends_on) = 'array'),
    needs_separate_context boolean NOT NULL,
    write_keys jsonb NOT NULL CHECK (jsonb_typeof(write_keys) = 'array' AND jsonb_array_length(write_keys) > 0),
    estimated_cost_micros bigint NOT NULL CHECK (estimated_cost_micros > 0),
    actual_cost_micros bigint CHECK (actual_cost_micros IS NULL OR actual_cost_micros > 0),
    requires_review boolean NOT NULL,
    review_status text NOT NULL CHECK (review_status IN ('not-required', 'pending', 'approved', 'rejected')),
    status text NOT NULL CHECK (status IN ('pending', 'running', 'implemented', 'succeeded', 'failed')),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    detail text CHECK (detail IS NULL OR length(detail) BETWEEN 1 AND 2000),
    started_at timestamptz(3),
    completed_at timestamptz(3),
    PRIMARY KEY (jira_key, run, subtask_id),
    FOREIGN KEY (jira_key, run) REFERENCES subagent_execution_runs (jira_key, run),
    CHECK ((requires_review AND review_status <> 'not-required') OR (NOT requires_review AND review_status = 'not-required')),
    CHECK ((status = 'succeeded' AND actual_cost_micros IS NOT NULL) OR status <> 'succeeded'),
    CHECK ((status <> 'succeeded' OR NOT requires_review OR review_status = 'approved')),
    CHECK ((status IN ('running', 'implemented', 'succeeded', 'failed') AND started_at IS NOT NULL) OR status = 'pending'),
    CHECK ((status IN ('implemented', 'succeeded', 'failed') AND completed_at IS NOT NULL)
        OR status IN ('pending', 'running')),
    CHECK (actual_cost_micros IS NULL OR actual_cost_micros <= estimated_cost_micros)
);

CREATE INDEX subagent_child_runs_parent_order
    ON subagent_child_runs (jira_key, run, group_number, ordinal);

GRANT SELECT ON subagent_execution_runs TO event_reader;
GRANT SELECT ON subagent_child_runs TO event_reader;
GRANT SELECT, INSERT ON subagent_execution_runs TO event_writer;
GRANT SELECT, INSERT ON subagent_child_runs TO event_writer;
GRANT UPDATE (status, detail, completed_at) ON subagent_execution_runs TO event_writer;
GRANT UPDATE (child_workflow_id, child_execution_id, actual_cost_micros, review_status, status,
    attempt_count, detail, started_at, completed_at) ON subagent_child_runs TO event_writer;
