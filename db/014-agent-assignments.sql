CREATE TABLE IF NOT EXISTS agent_assignment_versions (
    version_id uuid PRIMARY KEY,
    scope_type text NOT NULL CHECK (scope_type IN ('global', 'project')),
    project_key text CHECK (project_key IS NULL OR project_key ~ '^[A-Z][A-Z0-9_]{1,19}$'),
    status text NOT NULL CHECK (status IN ('pending-approval', 'active', 'superseded', 'rejected')),
    assignments jsonb NOT NULL,
    project_policy jsonb,
    pull_request jsonb NOT NULL,
    summary text NOT NULL DEFAULT '',
    created_by text NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    approved_by text,
    approved_at timestamptz(3),
    activated_at timestamptz(3),
    activated_by text,
    superseded_at timestamptz(3),
    CHECK (jsonb_typeof(assignments) = 'object'),
    CHECK (project_policy IS NULL OR jsonb_typeof(project_policy) = 'object'),
    CHECK (jsonb_typeof(pull_request) = 'object'),
    CHECK ((scope_type = 'project') = (project_key IS NOT NULL)),
    CHECK ((scope_type = 'project') = (project_policy IS NOT NULL)),
    CHECK (status <> 'active' OR activated_at IS NOT NULL),
    CHECK (status <> 'pending-approval' OR activated_at IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_assignment_one_active_global
    ON agent_assignment_versions (scope_type)
    WHERE scope_type = 'global' AND status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS agent_assignment_one_active_project
    ON agent_assignment_versions (project_key)
    WHERE scope_type = 'project' AND status = 'active';

CREATE INDEX IF NOT EXISTS agent_assignment_versions_scope
    ON agent_assignment_versions (scope_type, project_key, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_assignment_decision_options (
    decision_key text PRIMARY KEY,
    role text NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
    agent text NOT NULL CHECK (agent IN ('claude-code', 'codex')),
    model text NOT NULL,
    model_provider text NOT NULL,
    tier text NOT NULL CHECK (tier IN ('cheap', 'mid', 'top')),
    default_rank integer NOT NULL CHECK (default_rank > 0),
    execution jsonb NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (role, agent, model),
    CHECK (jsonb_typeof(execution) = 'object')
);

INSERT INTO agent_assignment_decision_options
    (decision_key, role, agent, model, model_provider, tier, default_rank, execution)
VALUES
    ('planner-claude-opus', 'planner', 'claude-code', 'Opus', 'anthropic', 'top', 1, '{"protocol":"acp","modelConfigId":"model"}'),
    ('planner-claude-sonnet', 'planner', 'claude-code', 'Sonnet', 'anthropic', 'mid', 2, '{"protocol":"acp","modelConfigId":"model"}'),
    ('planner-codex-gpt-5-1', 'planner', 'codex', 'gpt-5.1-codex', 'openai', 'top', 3, '{"protocol":"acp","modelConfigId":"model"}'),
    ('implementer-claude-sonnet', 'implementer', 'claude-code', 'Sonnet', 'anthropic', 'mid', 1, '{"protocol":"acp","modelConfigId":"model"}'),
    ('implementer-claude-opus', 'implementer', 'claude-code', 'Opus', 'anthropic', 'top', 2, '{"protocol":"acp","modelConfigId":"model"}'),
    ('implementer-claude-haiku', 'implementer', 'claude-code', 'Haiku', 'anthropic', 'cheap', 3, '{"protocol":"acp","modelConfigId":"model"}'),
    ('reviewer-codex-gpt-5-1', 'reviewer', 'codex', 'gpt-5.1-codex', 'openai', 'top', 1, '{"protocol":"acp","modelConfigId":"model"}')
ON CONFLICT (decision_key) DO NOTHING;

-- Older 014 previews offered reverse provider pairs, but Claude reviewer sessions do not
-- have enforced read-only sandbox metadata and a Codex implementer therefore has no
-- independent executable reviewer. Supersede those approved versions unchanged, then
-- activate migration-derived copies with only the unexecutable role overrides removed.
-- This preserves both the original approval history and unrelated approved overrides
-- such as a global planner used by projects that already override Implementer and Reviewer.
-- The migration runner applies this file in one transaction.
CREATE TEMPORARY TABLE agent_assignment_migration_removed_roles AS
WITH removed_options(role, agent, model) AS (
    VALUES
        ('implementer'::text, 'codex'::text, 'gpt-5.1-codex'::text),
        ('reviewer'::text, 'claude-code'::text, 'Sonnet'::text),
        ('reviewer'::text, 'claude-code'::text, 'Opus'::text)
)
SELECT versions.version_id, array_agg(DISTINCT removed.role) AS removed_roles
FROM agent_assignment_versions versions
JOIN removed_options removed
  ON versions.assignments ? removed.role
 AND jsonb_typeof(versions.assignments -> removed.role) = 'object'
 AND versions.assignments -> removed.role ->> 'agent' = removed.agent
 AND versions.assignments -> removed.role ->> 'model' = removed.model
WHERE versions.status = 'active'
GROUP BY versions.version_id;

UPDATE agent_assignment_versions versions
SET status = 'superseded', superseded_at = clock_timestamp()
WHERE version_id IN (SELECT version_id FROM agent_assignment_migration_removed_roles);

INSERT INTO agent_assignment_versions (
    version_id, scope_type, project_key, status, assignments, project_policy, pull_request,
    summary, created_by, created_at, approved_by, approved_at, activated_at, activated_by, superseded_at
)
SELECT
    gen_random_uuid(), versions.scope_type, versions.project_key, 'active',
    versions.assignments - removed.removed_roles,
    versions.project_policy,
    versions.pull_request || jsonb_build_object(
        'migration', jsonb_build_object(
            'id', 'db/014-agent-assignments',
            'sourceVersionId', versions.version_id,
            'removedRoles', to_jsonb(removed.removed_roles)
        )
    ),
    versions.summary, versions.created_by, clock_timestamp(), NULL, NULL,
    clock_timestamp(), 'db/014-agent-assignments', NULL
FROM agent_assignment_versions versions
JOIN agent_assignment_migration_removed_roles removed USING (version_id);

DROP TABLE agent_assignment_migration_removed_roles;

DELETE FROM agent_assignment_decision_options
WHERE decision_key IN (
    'implementer-codex-gpt-5-1',
    'reviewer-claude-sonnet',
    'reviewer-claude-opus'
);

CREATE TABLE IF NOT EXISTS run_agent_assignment_pins (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    role text NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
    agent text NOT NULL,
    model text NOT NULL,
    account_alias text,
    model_provider text NOT NULL,
    source text NOT NULL CHECK (source IN ('default', 'global', 'project')),
    source_version_id uuid REFERENCES agent_assignment_versions(version_id),
    assignment jsonb NOT NULL,
    validation jsonb NOT NULL,
    pinned_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run, role),
    CHECK (jsonb_typeof(assignment) = 'object'),
    CHECK (jsonb_typeof(validation) = 'object')
);

ALTER TABLE run_subscription_account_references
    DROP CONSTRAINT IF EXISTS run_subscription_account_references_jira_key_run_fkey;

ALTER TABLE task_plans
    DROP CONSTRAINT IF EXISTS task_plans_planner_agent_check;
ALTER TABLE task_plans
    ADD CONSTRAINT task_plans_planner_agent_check CHECK (planner_agent IN ('claude-code', 'codex'));

CREATE INDEX IF NOT EXISTS run_agent_assignment_pins_account
    ON run_agent_assignment_pins (account_alias);

GRANT SELECT ON agent_assignment_decision_options TO event_reader;
GRANT SELECT ON agent_assignment_decision_options TO event_writer;
GRANT SELECT ON agent_assignment_decision_options TO control_writer;
GRANT SELECT ON agent_assignment_versions TO event_reader;
GRANT SELECT ON agent_assignment_versions TO event_writer;
GRANT SELECT, INSERT, UPDATE ON agent_assignment_versions TO control_writer;
GRANT SELECT ON run_agent_assignment_pins TO event_reader;
GRANT SELECT, INSERT ON run_agent_assignment_pins TO event_writer;
GRANT SELECT, INSERT ON run_agent_assignment_pins TO control_writer;

GRANT SELECT, INSERT ON run_subscription_account_references TO event_writer;
