CREATE TABLE IF NOT EXISTS jira_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    execution_id uuid NOT NULL,
    admitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    comment_reserved boolean NOT NULL DEFAULT false,
    PRIMARY KEY (jira_key, run)
);

GRANT SELECT ON jira_runs TO event_reader;
GRANT SELECT, INSERT (jira_key, run, execution_id), UPDATE (comment_reserved) ON jira_runs TO event_writer;
