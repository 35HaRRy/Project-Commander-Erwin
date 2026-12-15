CREATE TABLE IF NOT EXISTS task_scheduler_tasks (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    project_key text NOT NULL CHECK (project_key ~ '^[A-Z][A-Z0-9_]+$'),
    priority text NOT NULL CHECK (priority IN ('highest', 'high', 'medium', 'low', 'lowest')),
    priority_rank smallint NOT NULL CHECK (priority_rank BETWEEN 0 AND 4),
    ready_at timestamptz(3) NOT NULL,
    blocked_by jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(blocked_by) = 'array'),
    planned_files jsonb NOT NULL CHECK (jsonb_typeof(planned_files) = 'array' AND jsonb_array_length(planned_files) > 0),
    modules jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(modules) = 'array'),
    plan_revision text,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
    status text NOT NULL CHECK (status IN ('queued', 'leased', 'running', 'completed', 'failed', 'cancelled')),
    enqueued_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    lease_token uuid,
    lease_expires_at timestamptz(3),
    started_at timestamptz(3),
    finished_at timestamptz(3),
    queue_time_ms integer CHECK (queue_time_ms IS NULL OR queue_time_ms >= 0),
    execution_id text,
    terminal_reason text,
    PRIMARY KEY (jira_key, run),
    CHECK ((status IN ('leased', 'running')) OR lease_token IS NULL),
    CHECK ((status = 'running' AND started_at IS NOT NULL) OR status <> 'running'),
    CHECK ((status IN ('completed', 'failed', 'cancelled') AND finished_at IS NOT NULL)
        OR status NOT IN ('completed', 'failed', 'cancelled'))
);

CREATE UNIQUE INDEX IF NOT EXISTS task_scheduler_tasks_lease_token_unique
    ON task_scheduler_tasks (lease_token) WHERE lease_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_scheduler_tasks_status_order
    ON task_scheduler_tasks (status, priority_rank, ready_at, jira_key, run);
CREATE INDEX IF NOT EXISTS task_scheduler_tasks_project_status
    ON task_scheduler_tasks (project_key, status);

CREATE TABLE IF NOT EXISTS task_scheduler_config (
    scope text NOT NULL CHECK (scope IN ('global', 'project', 'module')),
    scope_key text NOT NULL DEFAULT '',
    concurrency_limit integer NOT NULL CHECK (concurrency_limit BETWEEN 1 AND 1000),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_by text NOT NULL,
    PRIMARY KEY (scope, scope_key),
    CHECK (scope <> 'global' OR scope_key = '')
);

INSERT INTO task_scheduler_config (scope, scope_key, concurrency_limit, updated_by)
VALUES
    ('global', '', 2, 'migration db/016'),
    ('project', '', 1, 'migration db/016'),
    ('module', '', 1, 'migration db/016')
ON CONFLICT (scope, scope_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS task_scheduler_jira_blockers (
    jira_key text PRIMARY KEY,
    status text NOT NULL CHECK (status IN ('ready', 'in-progress', 'awaiting-human', 'waiting', 'blocked', 'failed', 'done', 'cancelled')),
    updated_by text NOT NULL,
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    source_event_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS task_scheduler_events (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    jira_key text,
    run integer,
    event text NOT NULL,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
    occurred_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS task_scheduler_events_task
    ON task_scheduler_events (jira_key, run, event_id);
CREATE INDEX IF NOT EXISTS task_scheduler_events_event
    ON task_scheduler_events (event, event_id);

GRANT SELECT ON task_scheduler_tasks TO event_reader;
GRANT SELECT ON task_scheduler_config TO event_reader;
GRANT SELECT ON task_scheduler_jira_blockers TO event_reader;
GRANT SELECT ON task_scheduler_events TO event_reader;

GRANT SELECT, INSERT, UPDATE ON task_scheduler_tasks TO event_writer;
GRANT SELECT, INSERT, UPDATE ON task_scheduler_config TO event_writer;
GRANT SELECT, INSERT, UPDATE ON task_scheduler_jira_blockers TO event_writer;
GRANT SELECT, INSERT ON task_scheduler_events TO event_writer;
GRANT USAGE, SELECT ON SEQUENCE task_scheduler_events_event_id_seq TO event_writer;

GRANT SELECT, INSERT, UPDATE ON task_scheduler_tasks TO control_writer;
GRANT SELECT, INSERT, UPDATE ON task_scheduler_config TO control_writer;
GRANT SELECT, INSERT, UPDATE ON task_scheduler_jira_blockers TO control_writer;
GRANT SELECT, INSERT ON task_scheduler_events TO control_writer;
GRANT USAGE, SELECT ON SEQUENCE task_scheduler_events_event_id_seq TO control_writer;
