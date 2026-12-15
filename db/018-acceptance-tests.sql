CREATE TABLE acceptance_test_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    plan_sha256 text NOT NULL CHECK (plan_sha256 ~ '^[a-f0-9]{64}$'),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    writer_agent text NOT NULL CHECK (writer_agent = 'claude-code'),
    writer_mode text NOT NULL CHECK (writer_mode IN ('acp', 'simulated')),
    write_scope jsonb NOT NULL CHECK (jsonb_typeof(write_scope) = 'array'),
    test_files jsonb NOT NULL CHECK (jsonb_typeof(test_files) = 'array' AND jsonb_array_length(test_files) > 0),
    failing_tests jsonb NOT NULL CHECK (jsonb_typeof(failing_tests) = 'array' AND jsonb_array_length(failing_tests) > 0),
    evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
    detail text NOT NULL CHECK (length(detail) BETWEEN 1 AND 2000),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run, plan_sha256),
    CHECK ((evidence->>'testsFailed')::integer > 0)
);

GRANT SELECT, INSERT ON acceptance_test_runs TO event_writer;
GRANT SELECT ON acceptance_test_runs TO event_reader;
