DO $$
DECLARE
    con_name text;
BEGIN
    SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'task_scheduler_tasks'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%planned_files%'
      AND pg_get_constraintdef(c.oid) LIKE '%jsonb_array_length%';
    IF con_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE task_scheduler_tasks DROP CONSTRAINT %I', con_name);
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'task_scheduler_tasks'
          AND c.conname = 'task_scheduler_tasks_planned_files_array'
    ) THEN
        ALTER TABLE task_scheduler_tasks
            ADD CONSTRAINT task_scheduler_tasks_planned_files_array
            CHECK (jsonb_typeof(planned_files) = 'array');
    END IF;
END $$;

DO $$
DECLARE
    con_name text;
BEGIN
    SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'task_scheduler_config'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%concurrency_limit%'
      AND pg_get_constraintdef(c.oid) NOT LIKE '%>= 0%';
    IF con_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE task_scheduler_config DROP CONSTRAINT %I', con_name);
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'task_scheduler_config'
          AND c.conname = 'task_scheduler_config_limit_range'
    ) THEN
        ALTER TABLE task_scheduler_config
            ADD CONSTRAINT task_scheduler_config_limit_range
            CHECK (concurrency_limit BETWEEN 0 AND 1000);
    END IF;
END $$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_writer') THEN
        GRANT SELECT, INSERT, UPDATE ON task_scheduler_tasks TO maintenance_writer;
        GRANT SELECT ON task_scheduler_config TO maintenance_writer;
        GRANT SELECT, INSERT, UPDATE ON task_scheduler_jira_blockers TO maintenance_writer;
        GRANT SELECT, INSERT ON task_scheduler_events TO maintenance_writer;
        GRANT USAGE, SELECT ON SEQUENCE task_scheduler_events_event_id_seq TO maintenance_writer;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_reader') THEN
        GRANT SELECT ON task_scheduler_tasks, task_scheduler_config,
            task_scheduler_jira_blockers, task_scheduler_events TO maintenance_reader;
    END IF;
END $$;
