-- Definitive Jira create rejection is retryable; do not conflate it with an
-- uncertain/lost acknowledgement. Preserve every previously valid status.
ALTER TABLE agent_task_proposals DROP CONSTRAINT agent_task_proposals_status_check;
ALTER TABLE agent_task_proposals ADD CONSTRAINT agent_task_proposals_status_check
    CHECK (status IN ('kept-in-run', 'existing', 'created', 'create-uncertain', 'create-rejected'));

-- Separately queued, deduplicated supervisor notifications for confirmed build
-- prerequisite proposals. No external send occurs in the implementation step.
CREATE TABLE build_prerequisite_notifications (
    source_jira_key text NOT NULL CHECK (source_jira_key ~ '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$'),
    fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
    source_run integer NOT NULL CHECK (source_run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    proposal_jira_key text NOT NULL CHECK (proposal_jira_key ~ '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$'),
    supervisor text NOT NULL CHECK (length(supervisor) BETWEEN 1 AND 128),
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (source_jira_key, fingerprint),
    CHECK (split_part(source_jira_key, '-', 1) = split_part(proposal_jira_key, '-', 1))
);
GRANT SELECT, INSERT ON build_prerequisite_notifications TO event_writer;
GRANT SELECT ON build_prerequisite_notifications TO event_reader;
