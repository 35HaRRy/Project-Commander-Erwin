CREATE TABLE merge_queue_runs (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('queued', 'merging', 'conflict', 'correcting', 'merged', 'blocked', 'failed')),
    current_round integer NOT NULL CHECK (current_round > 0),
    pull_request jsonb NOT NULL,
    protection jsonb NOT NULL DEFAULT '{}'::jsonb,
    attempts jsonb NOT NULL DEFAULT '[]'::jsonb,
    approved_revision text NOT NULL CHECK (approved_revision ~ '^[0-9a-fA-F]{40}$'),
    approved_by text NOT NULL,
    merged_revision text CHECK (merged_revision IS NULL OR merged_revision ~ '^[0-9a-fA-F]{40}$'),
    merge_commit_sha text CHECK (merge_commit_sha IS NULL OR merge_commit_sha ~ '^[0-9a-fA-F]{40}$'),
    detail text NOT NULL DEFAULT '',
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run),
    CHECK ((status = 'merged' AND merged_revision IS NOT NULL) OR (status <> 'merged'))
);

GRANT SELECT, INSERT ON merge_queue_runs TO event_writer;
GRANT UPDATE (status, current_round, pull_request, protection, attempts, approved_revision, approved_by, merged_revision, merge_commit_sha, detail, updated_at) ON merge_queue_runs TO event_writer;
GRANT SELECT ON merge_queue_runs TO event_reader;
