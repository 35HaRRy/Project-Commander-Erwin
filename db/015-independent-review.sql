CREATE TABLE independent_review_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    mode text NOT NULL CHECK (mode IN ('native', 'simulated')),
    status text NOT NULL CHECK (status IN ('in-progress', 'approved', 'blocked', 'failed')),
    current_round integer NOT NULL CHECK (current_round BETWEEN 1 AND 3),
    implementation_provider text NOT NULL,
    implementation_tier text NOT NULL CHECK (implementation_tier IN ('cheap', 'mid', 'top')),
    reviewer_provider text NOT NULL,
    reviewer_tier text NOT NULL CHECK (reviewer_tier IN ('cheap', 'mid', 'top')),
    pull_request jsonb NOT NULL,
    context jsonb NOT NULL DEFAULT '{}'::jsonb,
    rounds jsonb NOT NULL DEFAULT '[]'::jsonb,
    detail text NOT NULL DEFAULT '',
    supervisor_escalation jsonb NOT NULL DEFAULT 'null'::jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run),
    CHECK (lower(implementation_provider) <> lower(reviewer_provider)),
    CHECK (reviewer_tier IN ('mid', 'top'))
);

GRANT SELECT, INSERT ON independent_review_runs TO event_writer;
GRANT UPDATE (status, current_round, implementation_provider, implementation_tier, reviewer_provider, reviewer_tier, pull_request, context, rounds, detail, supervisor_escalation, updated_at) ON independent_review_runs TO event_writer;
GRANT SELECT ON independent_review_runs TO event_reader;
