CREATE TABLE IF NOT EXISTS jira_status_repairs (
    repair_id uuid PRIMARY KEY,
    project_key text NOT NULL,
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    from_status text NOT NULL,
    to_status text NOT NULL CHECK (to_status IN ('In Progress', 'Awaiting Human', 'Blocked', 'Failed', 'Cancelled')),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'applied', 'superseded')),
    detected_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    approved_by text,
    approved_at timestamptz(3),
    settled_at timestamptz(3),
    CHECK (status NOT IN ('approved', 'applied') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS jira_status_repairs_open_once
    ON jira_status_repairs (jira_key, run) WHERE status IN ('pending', 'approved');

-- Transitions the reconciler requested, so their webhooks are not mistaken for a person reopening the Task.
CREATE TABLE IF NOT EXISTS jira_status_corrections (
    correction_id bigserial PRIMARY KEY,
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    from_status text NOT NULL,
    to_status text NOT NULL,
    requested_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    webhook_event_id text
);

CREATE INDEX IF NOT EXISTS jira_status_corrections_run
    ON jira_status_corrections (jira_key, run, correction_id DESC);

ALTER TABLE jira_reconciliation_actions DROP CONSTRAINT IF EXISTS jira_reconciliation_actions_action_check;
ALTER TABLE jira_reconciliation_actions ADD CONSTRAINT jira_reconciliation_actions_action_check CHECK (action IN (
    'intake-started',
    'status-corrected',
    'jira-cancel-synced',
    'description-edit-synced',
    'historical-done-discrepancy',
    'transition-unavailable',
    'skipped-status-changed',
    'skipped-project-not-ready',
    'skipped-disengaged',
    'skipped-cancelled',
    'skipped-ineligible',
    'already-in-sync'
));

GRANT SELECT, UPDATE (status, approved_by, approved_at) ON jira_status_repairs TO control_writer;
GRANT SELECT, UPDATE (webhook_event_id) ON jira_status_corrections TO control_writer;
GRANT SELECT ON jira_status_repairs, jira_status_corrections TO event_reader;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_writer') THEN
        GRANT SELECT, INSERT, UPDATE ON jira_status_repairs, jira_status_corrections TO maintenance_writer;
        GRANT USAGE, SELECT ON SEQUENCE jira_status_corrections_correction_id_seq TO maintenance_writer;
        GRANT SELECT ON deployment_runs, verification_runs, independent_review_runs TO maintenance_writer;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_reader') THEN
        GRANT SELECT ON jira_status_repairs, jira_status_corrections TO maintenance_reader;
    END IF;
END $$;
