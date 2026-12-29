ALTER TABLE run_recovery_events
    DROP CONSTRAINT IF EXISTS run_recovery_events_event_type_check;

ALTER TABLE run_recovery_events
    ADD CONSTRAINT run_recovery_events_event_type_check CHECK (event_type IN (
        'checkpoint-opened',
        'checkpoint-resolved',
        'budget-approved-via-continue',
        'replan-queued',
        'replan-executed',
        'jira-cancel-received',
        'jira-reopen-allocated',
        'jira-recovery-unauthorized',
        'signal-delivery-failed',
        'replan-ignored-formatting',
        'plan-rejection-replan',
        'scope-recheck-replan',
        'recovery-reminder-sent'
    ));

GRANT SELECT ON jira_runs TO control_writer;
