-- Keep all existing Jira keys, Run primary keys, workflow IDs and history links.
-- A stable Task ID is independent of a Run or mutable repository URL.
CREATE TABLE task_tracker_identities (
    task_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_key text NOT NULL,
    tracker text NOT NULL CHECK (tracker IN ('jira','github')),
    reference text NOT NULL,
    external_id text,
    external_bound_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (project_key, tracker, reference),
    UNIQUE (project_key, tracker, external_id)
);
INSERT INTO task_tracker_identities(project_key, tracker, reference)
SELECT DISTINCT split_part(jira_key, '-', 1), 'jira', jira_key
FROM (
    SELECT jira_key FROM jira_runs
    UNION
    SELECT jira_key FROM lead_events_with_archive
    UNION
    SELECT jira_key FROM agent_task_proposals
) AS history
WHERE jira_key ~ '^[A-Z][A-Z0-9_]+-[1-9][0-9]*$' AND length(jira_key) <= 64
ON CONFLICT DO NOTHING;

-- Every step has a durable reservation before the ambiguous external POST.
-- A lost response is reconciled by its marker. It cannot be blindly repeated.
CREATE TABLE task_tracker_step_comments (
    task_id uuid NOT NULL REFERENCES task_tracker_identities(task_id),
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    step_number smallint NOT NULL CHECK (step_number BETWEEN 0 AND 11),
    reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    delivered_at timestamptz,
    PRIMARY KEY (task_id, run, workflow_id, execution_id, step_number)
);
GRANT SELECT ON task_tracker_identities TO event_writer, maintenance_writer;
GRANT INSERT (project_key,tracker,reference,external_id,external_bound_at) ON task_tracker_identities TO event_writer, maintenance_writer;
GRANT UPDATE (external_id,external_bound_at) ON task_tracker_identities TO event_writer, maintenance_writer;
GRANT SELECT ON task_tracker_identities TO event_reader, maintenance_reader, control_writer;
GRANT SELECT, INSERT, DELETE ON task_tracker_step_comments TO maintenance_writer;
GRANT UPDATE (delivered_at) ON task_tracker_step_comments TO maintenance_writer;
GRANT SELECT ON task_tracker_step_comments TO event_reader, maintenance_reader, event_writer;

-- A definite reject is distinct from an ambiguous create; only the latter is
-- prevented from retrying until the remote fingerprint is observable.
ALTER TABLE agent_task_proposals DROP CONSTRAINT agent_task_proposals_status_check;
ALTER TABLE agent_task_proposals ADD CHECK (status IN ('kept-in-run','existing','created','create-uncertain','create-rejected'));
GRANT INSERT, DELETE ON task_tracker_step_comments TO event_writer;
GRANT UPDATE (delivered_at) ON task_tracker_step_comments TO event_writer;

-- New ancillary projection audit outcome, keeping all historical action values.
ALTER TABLE jira_reconciliation_actions DROP CONSTRAINT jira_reconciliation_actions_action_check;
ALTER TABLE jira_reconciliation_actions ADD CONSTRAINT jira_reconciliation_actions_action_check CHECK (action IN (
    'intake-started','status-corrected','jira-cancel-synced','description-edit-synced',
    'historical-done-discrepancy','transition-unavailable','skipped-status-changed',
    'skipped-project-not-ready','skipped-disengaged','skipped-cancelled','skipped-ineligible',
    'already-in-sync','tracker-progress-pending'
));
