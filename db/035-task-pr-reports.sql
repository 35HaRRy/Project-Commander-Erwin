CREATE TABLE IF NOT EXISTS skill_invocation_events (
    event_id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    idempotency_key text NOT NULL UNIQUE CHECK (length(trim(idempotency_key)) BETWEEN 1 AND 300),
    jira_key text NOT NULL CHECK (jira_key ~ '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$'),
    run integer NOT NULL CHECK (run > 0),
    project_key text NOT NULL CHECK (project_key ~ '^[A-Z][A-Z0-9_]{1,19}$'),
    workflow_id text NOT NULL CHECK (length(trim(workflow_id)) BETWEEN 1 AND 300),
    execution_id uuid NOT NULL,
    step_number smallint NOT NULL CHECK (step_number BETWEEN 1 AND 11),
    step text NOT NULL CHECK (step IN (
        'intake', 'triage', 'clarity-gate', 'plan', 'implement',
        'verify', 'independent-review', 'human-approval',
        'merge-and-deploy', 'post-merge', 'close'
    )),
    role text NOT NULL CHECK (role IN (
        'planner', 'implementer', 'test-writer', 'reviewer', 'ops-triage', 'retro'
    )),
    skill_name text NOT NULL CHECK (length(trim(skill_name)) BETWEEN 1 AND 200),
    model text,
    provider text,
    written_by text NOT NULL DEFAULT 'code' CHECK (written_by = 'code'),
    occurred_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS skill_invocation_events_run_idx
    ON skill_invocation_events (jira_key, run, occurred_at);

CREATE INDEX IF NOT EXISTS skill_invocation_events_project_skill_idx
    ON skill_invocation_events (project_key, skill_name, occurred_at);

GRANT SELECT, INSERT ON skill_invocation_events TO event_writer;
GRANT SELECT, INSERT ON skill_invocation_events TO control_writer;
GRANT SELECT ON skill_invocation_events TO event_reader;
