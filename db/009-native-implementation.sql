ALTER TABLE lead_events DROP CONSTRAINT IF EXISTS lead_events_simulated_check;

CREATE TABLE implementation_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    mode text NOT NULL CHECK (mode = 'native'),
    status text NOT NULL CHECK (status IN (
        'in-progress', 'dependency-approval-required', 'succeeded', 'failed', 'rejected'
    )),
    plan_sha256 text NOT NULL CHECK (plan_sha256 ~ '^[a-f0-9]{64}$'),
    base_ref text CHECK (base_ref IS NULL OR base_ref ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'),
    branch text CHECK (branch IS NULL OR length(branch) BETWEEN 1 AND 255),
    detail text NOT NULL DEFAULT '',
    checkpoints jsonb NOT NULL DEFAULT '{}'::jsonb,
    dependency jsonb NOT NULL DEFAULT '{}'::jsonb,
    model_usage jsonb NOT NULL DEFAULT '{}'::jsonb,
    pull_request jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run)
);

GRANT SELECT, INSERT ON implementation_runs TO event_writer;
GRANT UPDATE (status, branch, detail, checkpoints, dependency, model_usage, pull_request, base_ref, updated_at) ON implementation_runs TO event_writer;
GRANT SELECT ON implementation_runs TO event_reader;
