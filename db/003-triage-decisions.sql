CREATE TABLE IF NOT EXISTS run_pinned_versions (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    rules_version text NOT NULL,
    skills_version text NOT NULL,
    prompts_version text NOT NULL,
    routing_version text NOT NULL,
    bundle_sha256 text NOT NULL,
    pinned_bundle jsonb NOT NULL,
    pinned_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run)
);

CREATE TABLE IF NOT EXISTS triage_decisions (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    decision_point text NOT NULL CHECK (decision_point IN ('triage', 'execution-mode-reassessment')),
    rules_version text NOT NULL,
    skills_version text NOT NULL,
    prompts_version text NOT NULL,
    routing_version text NOT NULL,
    bundle_sha256 text NOT NULL,
    inputs jsonb NOT NULL,
    outcome jsonb NOT NULL,
    decided_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run, decision_point),
    FOREIGN KEY (jira_key, run) REFERENCES run_pinned_versions (jira_key, run)
);

GRANT SELECT, INSERT ON run_pinned_versions TO event_writer;
GRANT SELECT ON run_pinned_versions TO event_reader;
GRANT SELECT, INSERT ON triage_decisions TO event_writer;
GRANT SELECT ON triage_decisions TO event_reader;
