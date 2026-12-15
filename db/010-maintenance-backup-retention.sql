DO $$
BEGIN
    CREATE ROLE maintenance_reader LOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
    CREATE ROLE maintenance_writer LOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS maintenance_backup_runs (
    backup_id text PRIMARY KEY,
    workflow_id text NOT NULL,
    trigger text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    started_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz(3),
    destination text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    error text,
    CHECK (completed_at IS NULL OR status <> 'running')
);

ALTER TABLE maintenance_backup_runs DROP CONSTRAINT IF EXISTS maintenance_backup_runs_workflow_id_key;

CREATE TABLE IF NOT EXISTS maintenance_restore_rehearsals (
    rehearsal_id text PRIMARY KEY,
    workflow_id text NOT NULL UNIQUE,
    backup_id text,
    trigger text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'verified', 'failed')),
    started_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz(3),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    error text,
    CHECK (completed_at IS NULL OR status <> 'running')
);

CREATE TABLE IF NOT EXISTS maintenance_cleanup_runs (
    cleanup_id text PRIMARY KEY,
    workflow_id text NOT NULL UNIQUE,
    trigger text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    started_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz(3),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    error text,
    CHECK (completed_at IS NULL OR status <> 'running')
);

CREATE TABLE IF NOT EXISTS maintenance_audit_archive (
    jira_key text NOT NULL,
    run integer NOT NULL,
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    step_number smallint NOT NULL,
    step text NOT NULL,
    outcome text NOT NULL,
    occurred_at timestamptz(3) NOT NULL,
    duration_ms bigint,
    simulated boolean,
    detail text NOT NULL,
    archived_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (execution_id, step_number, outcome, occurred_at)
);

DROP VIEW IF EXISTS lead_events_with_archive;
ALTER TABLE maintenance_audit_archive ALTER COLUMN duration_ms TYPE bigint;

CREATE OR REPLACE VIEW lead_events_with_archive AS
SELECT jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail
FROM lead_events
UNION ALL
SELECT jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail
FROM maintenance_audit_archive;

GRANT SELECT ON lead_events_with_archive TO event_writer, event_reader;

CREATE OR REPLACE FUNCTION lead_events_retention_expired(target_execution_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.lead_events
        WHERE execution_id = target_execution_id
        GROUP BY execution_id
        HAVING bool_or(step = 'close' AND outcome <> 'started')
           AND max(occurred_at) < now() - interval '365 days'
    )
$$;

CREATE OR REPLACE FUNCTION archive_expired_lead_events(target_execution_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    archived_count integer;
BEGIN
    INSERT INTO public.maintenance_audit_archive
        (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    SELECT jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail
    FROM public.lead_events
    WHERE execution_id = ANY(target_execution_ids)
      AND public.lead_events_retention_expired(execution_id)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS archived_count = ROW_COUNT;
    RETURN archived_count;
END $$;

REVOKE INSERT ON maintenance_audit_archive FROM maintenance_writer;
REVOKE EXECUTE ON FUNCTION lead_events_retention_expired(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lead_events_retention_expired(uuid) TO maintenance_writer;
REVOKE EXECUTE ON FUNCTION archive_expired_lead_events(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION archive_expired_lead_events(uuid[]) TO maintenance_writer;

ALTER TABLE lead_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS maintenance_read_lead_events ON lead_events;
CREATE POLICY maintenance_read_lead_events ON lead_events
    FOR SELECT TO event_writer, event_reader, maintenance_reader, maintenance_writer
    USING (true);
DROP POLICY IF EXISTS event_writer_insert_lead_events ON lead_events;
CREATE POLICY event_writer_insert_lead_events ON lead_events
    FOR INSERT TO event_writer
    WITH CHECK (true);
DROP POLICY IF EXISTS maintenance_writer_delete_expired_lead_events ON lead_events;
CREATE POLICY maintenance_writer_delete_expired_lead_events ON lead_events
    FOR DELETE TO maintenance_writer
    USING (lead_events_retention_expired(execution_id));

GRANT CREATE ON DATABASE erwin TO maintenance_writer;

DO $$
DECLARE
    table_name text;
BEGIN
    FOR table_name IN
        SELECT tablename FROM pg_tables WHERE schemaname = 'public'
    LOOP
        EXECUTE format('GRANT SELECT ON %I TO maintenance_reader', table_name);
    END LOOP;
END $$;

ALTER DEFAULT PRIVILEGES FOR ROLE erwin IN SCHEMA public GRANT SELECT ON TABLES TO maintenance_reader;

GRANT SELECT, INSERT, UPDATE ON maintenance_backup_runs TO maintenance_writer;
GRANT SELECT, INSERT, UPDATE ON maintenance_restore_rehearsals TO maintenance_writer;
GRANT SELECT, INSERT, UPDATE ON maintenance_cleanup_runs TO maintenance_writer;
GRANT SELECT ON maintenance_audit_archive TO maintenance_writer;
GRANT SELECT, DELETE ON lead_events TO maintenance_writer;
GRANT SELECT ON maintenance_backup_runs TO maintenance_reader;
GRANT SELECT ON maintenance_restore_rehearsals TO maintenance_reader;
GRANT SELECT ON maintenance_cleanup_runs TO maintenance_reader;
GRANT SELECT ON maintenance_audit_archive TO maintenance_reader;
