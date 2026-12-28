-- Volumes that received 010 from the maintenance worker before this file already have
-- lead_events_with_archive, which blocks the type change; rebuild it around the change.
DO $$
BEGIN
    IF to_regclass('public.lead_events_with_archive') IS NULL THEN
        ALTER TABLE lead_events ALTER COLUMN duration_ms TYPE bigint;
        RETURN;
    END IF;
    DROP VIEW lead_events_with_archive;
    ALTER TABLE lead_events ALTER COLUMN duration_ms TYPE bigint;
    CREATE VIEW lead_events_with_archive AS
    SELECT jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail
    FROM lead_events
    UNION ALL
    SELECT jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail
    FROM maintenance_audit_archive;
    GRANT SELECT ON lead_events_with_archive TO event_writer, event_reader;
END $$;
