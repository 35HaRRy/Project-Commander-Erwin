CREATE TABLE pr_approval_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('awaiting-decision', 'correcting', 'approved', 'stale')),
    current_round integer NOT NULL CHECK (current_round > 0),
    pull_request jsonb NOT NULL,
    rounds jsonb NOT NULL DEFAULT '[]'::jsonb,
    approved_revision text CHECK (approved_revision IS NULL OR approved_revision ~ '^[0-9a-fA-F]{40}$'),
    approved_by text,
    detail text NOT NULL DEFAULT '',
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run),
    CHECK ((status = 'approved' AND approved_revision IS NOT NULL AND approved_by IS NOT NULL)
        OR (status <> 'approved'))
);

GRANT SELECT, INSERT ON pr_approval_runs TO event_writer;
GRANT UPDATE (status, current_round, pull_request, rounds, approved_revision, approved_by, detail, updated_at) ON pr_approval_runs TO event_writer;
GRANT SELECT ON pr_approval_runs TO event_reader;

ALTER TABLE human_decisions
    ADD COLUMN decision_round integer NOT NULL DEFAULT 1 CHECK (decision_round > 0);

ALTER TABLE human_decisions DROP CONSTRAINT human_decisions_pkey;
ALTER TABLE human_decisions ADD PRIMARY KEY (execution_id, gate, revision, decision_round);
