-- Reconciliation reads durable reopen allocations and archived Run identity to avoid
-- stale corrections and to reject allocation of a duplicate initial Run.
GRANT SELECT ON jira_task_reopens, lead_events_with_archive TO maintenance_writer;

-- An explicit administrator approves an observed Ready backlog Task (not the entire
-- live Project). The registration timestamp prevents approval crossing a new connection.
CREATE TABLE jira_backlog_approvals (
    project_key text NOT NULL,
    jira_key text NOT NULL,
    connected_at timestamptz(3) NOT NULL,
    observed_run integer CHECK (observed_run IS NULL OR observed_run > 0),
    observed_action_id bigint NOT NULL,
    approved_by text NOT NULL CHECK (length(trim(approved_by)) > 0),
    approved_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (project_key, jira_key, connected_at),
    CHECK (split_part(jira_key, '-', 1) = project_key)
);
GRANT SELECT ON jira_backlog_approvals TO maintenance_writer, maintenance_reader, event_reader;
GRANT SELECT, INSERT ON jira_backlog_approvals TO control_writer;
GRANT INSERT ON jira_task_reopens TO maintenance_writer;
