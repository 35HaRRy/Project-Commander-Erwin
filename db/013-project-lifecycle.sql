CREATE TABLE IF NOT EXISTS project_lifecycle (
    project_key text PRIMARY KEY CHECK (project_key ~ '^[A-Z][A-Z0-9_]+$'),
    repository text NOT NULL,
    lifecycle_status text NOT NULL CHECK (lifecycle_status IN ('scaffolding', 'ready', 'blocked', 'offboarding', 'retired')),
    intake_enabled boolean NOT NULL,
    settings jsonb NOT NULL,
    workspace_root text NOT NULL,
    credential_namespace text NOT NULL,
    onboarding_pr jsonb,
    readiness jsonb,
    offboarding jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    CHECK ((lifecycle_status = 'ready' AND intake_enabled)
        OR (lifecycle_status <> 'ready' AND NOT intake_enabled))
);

CREATE UNIQUE INDEX IF NOT EXISTS project_lifecycle_repository_unique
    ON project_lifecycle (lower(repository));
CREATE UNIQUE INDEX IF NOT EXISTS project_lifecycle_workspace_root_unique
    ON project_lifecycle (workspace_root);
CREATE UNIQUE INDEX IF NOT EXISTS project_lifecycle_credential_namespace_unique
    ON project_lifecycle (credential_namespace);

GRANT SELECT ON project_lifecycle TO event_reader;
GRANT SELECT ON project_lifecycle TO event_writer;
GRANT SELECT, INSERT, UPDATE ON project_lifecycle TO control_writer;
