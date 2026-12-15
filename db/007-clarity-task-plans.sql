ALTER TABLE human_decisions DROP CONSTRAINT IF EXISTS human_decisions_reason_check;
ALTER TABLE human_decisions DROP CONSTRAINT IF EXISTS human_decisions_check;
ALTER TABLE human_decisions ADD CONSTRAINT human_decisions_reason_check CHECK (
    (action = 'reject' AND reason IS NOT NULL AND length(reason) BETWEEN 1 AND 500)
    OR (action = 'grill' AND reason IS NOT NULL AND length(reason) BETWEEN 1 AND 2000)
    OR (action NOT IN ('reject', 'grill') AND reason IS NULL)
);

CREATE TABLE task_plans (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    planner_agent text NOT NULL CHECK (planner_agent = 'claude-code'),
    planner_mode text NOT NULL CHECK (planner_mode IN ('acp', 'simulated')),
    plan_sha256 text NOT NULL CHECK (plan_sha256 ~ '^[a-f0-9]{64}$'),
    plan jsonb NOT NULL,
    applied_standards jsonb NOT NULL,
    clarity jsonb NOT NULL,
    write_scope jsonb NOT NULL,
    created_at timestamptz(3) NOT NULL,
    PRIMARY KEY (jira_key, run)
);

GRANT SELECT, INSERT ON task_plans TO event_writer;
GRANT SELECT ON task_plans TO event_reader;
