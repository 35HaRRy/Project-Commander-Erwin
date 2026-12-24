CREATE TABLE IF NOT EXISTS stage1_decision_comparisons (
    jira_key text NOT NULL CHECK (jira_key ~ '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$'),
    run integer NOT NULL CHECK (run > 0),
    decision_point text NOT NULL CHECK (decision_point IN (
        'risk-classification', 'clarity-gate', 'execution-mode', 'tier-routing', 'execution-mode-reassessment'
    )),
    evaluator text NOT NULL CHECK (length(trim(evaluator)) BETWEEN 1 AND 200),
    evaluator_version text NOT NULL CHECK (length(trim(evaluator_version)) BETWEEN 1 AND 200),
    rule_outcome jsonb NOT NULL CHECK (jsonb_typeof(rule_outcome) = 'object'),
    comparison_outcome jsonb NOT NULL CHECK (jsonb_typeof(comparison_outcome) = 'object'),
    agreed boolean NOT NULL,
    decided_at timestamptz(3) NOT NULL,
    recorded_by text NOT NULL,
    recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run, decision_point, evaluator, evaluator_version)
);

CREATE INDEX IF NOT EXISTS stage1_decision_comparisons_decided_at
    ON stage1_decision_comparisons (decided_at);

CREATE TABLE IF NOT EXISTS role_scorecards (
    month text PRIMARY KEY CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
    generated_by text NOT NULL,
    generated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

-- proposal_id becomes agent_assignment_versions.version_id when the proposal enters routing review.
CREATE TABLE IF NOT EXISTS routing_update_proposals (
    proposal_id uuid PRIMARY KEY,
    month text NOT NULL UNIQUE REFERENCES role_scorecards (month),
    baseline_version_id uuid REFERENCES agent_assignment_versions (version_id),
    baseline_assignments jsonb NOT NULL CHECK (jsonb_typeof(baseline_assignments) = 'object'),
    assignments jsonb NOT NULL CHECK (jsonb_typeof(assignments) = 'object'),
    changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
    summary text NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

GRANT SELECT, INSERT ON stage1_decision_comparisons, role_scorecards, routing_update_proposals TO control_writer;
GRANT SELECT ON stage1_decision_comparisons, role_scorecards, routing_update_proposals TO event_reader;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_writer') THEN
        GRANT SELECT, INSERT ON role_scorecards, routing_update_proposals TO maintenance_writer;
        GRANT SELECT ON agent_assignment_versions TO maintenance_writer;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_reader') THEN
        GRANT SELECT ON stage1_decision_comparisons, role_scorecards, routing_update_proposals,
            lead_events_with_archive TO maintenance_reader;
    END IF;
END $$;
