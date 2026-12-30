-- Every approval is an immutable receipt for an observed action; a changed
-- Run requires a new approval. The newest approved observation alone grants
-- admission, while prior decisions remain available as audit evidence.
ALTER TABLE jira_backlog_approvals
    DROP CONSTRAINT jira_backlog_approvals_pkey,
    ADD PRIMARY KEY (project_key, jira_key, connected_at, observed_action_id);
