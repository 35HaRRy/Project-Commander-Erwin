-- Per-step controls are independent of emergency and intake controls.
CREATE TABLE workflow_step_controls (
    scope text NOT NULL CHECK (scope IN ('global','project')),
    scope_key text NOT NULL,
    step text NOT NULL CHECK (step IN ('intake','triage','clarity-gate','plan','implement','verify','independent-review','human-approval','merge-and-deploy','post-merge','close')),
    disabled boolean NOT NULL,
    actor text NOT NULL,
    reason text,
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (scope, scope_key, step),
    CHECK ((scope = 'global' AND scope_key = 'global') OR (scope = 'project' AND scope_key <> 'global'))
);
CREATE TABLE workflow_step_control_events (
    event_id bigserial PRIMARY KEY,
    scope text NOT NULL,
    scope_key text NOT NULL,
    step text NOT NULL,
    disabled boolean NOT NULL,
    actor text NOT NULL,
    reason text,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE workflow_step_checkpoints (
    execution_id uuid NOT NULL,
    checkpoint integer NOT NULL CHECK (checkpoint > 0),
    workflow_id text NOT NULL,
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    project_key text NOT NULL,
    step text NOT NULL,
    step_number smallint NOT NULL CHECK (step_number BETWEEN 1 AND 11),
    reasons jsonb NOT NULL CHECK (jsonb_typeof(reasons) = 'array'),
    abandoned boolean NOT NULL DEFAULT false,
    waiting_since timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (execution_id, checkpoint)
);
CREATE TABLE workflow_step_checkpoint_events (
    event_id bigserial PRIMARY KEY,
    execution_id uuid NOT NULL,
    checkpoint integer NOT NULL,
    reasons jsonb NOT NULL CHECK (jsonb_typeof(reasons) = 'array'),
    abandoned boolean NOT NULL DEFAULT false,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (execution_id, checkpoint) REFERENCES workflow_step_checkpoints
);
CREATE INDEX workflow_step_checkpoints_waiting ON workflow_step_checkpoints (project_key, jira_key, run) WHERE reasons <> '[]'::jsonb AND NOT abandoned;
GRANT SELECT ON workflow_step_controls, workflow_step_control_events, workflow_step_checkpoints, workflow_step_checkpoint_events TO event_reader;
GRANT SELECT, INSERT, UPDATE ON workflow_step_controls TO control_writer;
GRANT SELECT, INSERT ON workflow_step_control_events TO control_writer;
GRANT USAGE ON SEQUENCE workflow_step_control_events_event_id_seq TO control_writer;
GRANT SELECT ON workflow_step_controls TO event_writer;
GRANT SELECT, INSERT, UPDATE ON workflow_step_checkpoints TO event_writer;
GRANT SELECT, INSERT ON workflow_step_checkpoint_events TO event_writer;
GRANT USAGE ON SEQUENCE workflow_step_checkpoint_events_event_id_seq TO event_writer;
