CREATE TABLE verification_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    mode text NOT NULL CHECK (mode IN ('native', 'simulated')),
    status text NOT NULL CHECK (status IN ('in-progress', 'verified', 'blocked', 'failed')),
    current_round integer NOT NULL CHECK (current_round BETWEEN 1 AND 3),
    base_effort text NOT NULL CHECK (base_effort IN ('low', 'medium', 'high')),
    pull_request jsonb NOT NULL,
    required_checks jsonb NOT NULL DEFAULT '[]'::jsonb,
    rounds jsonb NOT NULL DEFAULT '[]'::jsonb,
    detail text NOT NULL DEFAULT '',
    supervisor_escalation jsonb NOT NULL DEFAULT 'null'::jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run)
);

GRANT SELECT, INSERT ON verification_runs TO event_writer;
GRANT UPDATE (status, current_round, base_effort, pull_request, required_checks, rounds, detail, supervisor_escalation, updated_at) ON verification_runs TO event_writer;
GRANT SELECT ON verification_runs TO event_reader;
