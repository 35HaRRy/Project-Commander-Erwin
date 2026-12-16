CREATE TABLE agent_task_proposals (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN (
        'unrelated-finding', 'split', 'prerequisite', 'review-follow-up',
        'rejection', 'in-scope-work', 'budget-extension'
    )),
    title text NOT NULL,
    summary text NOT NULL,
    status text NOT NULL CHECK (status IN ('kept-in-run', 'existing', 'created', 'create-uncertain')),
    created_task_key text,
    detail text NOT NULL,
    slack_notified_at timestamptz(3),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run, fingerprint),
    CHECK (created_task_key IS NULL OR created_task_key ~ '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$')
);

CREATE INDEX agent_task_proposals_created_task ON agent_task_proposals (created_task_key) WHERE created_task_key IS NOT NULL;

GRANT SELECT, INSERT ON agent_task_proposals TO event_writer;
GRANT UPDATE (workflow_id, execution_id, kind, title, summary, status, created_task_key, detail, slack_notified_at, updated_at) ON agent_task_proposals TO event_writer;
GRANT SELECT ON agent_task_proposals TO event_reader;
