CREATE TABLE IF NOT EXISTS auth_users (
    user_id text PRIMARY KEY CHECK (length(trim(user_id)) BETWEEN 1 AND 128),
    email text NOT NULL UNIQUE CHECK (email = lower(trim(email)) AND length(email) BETWEEN 3 AND 320),
    display_name text NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 200),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    global_role text CHECK (global_role IS NULL OR global_role IN ('viewer', 'operator', 'admin', 'owner')),
    github_user_id text UNIQUE CHECK (github_user_id IS NULL OR length(trim(github_user_id)) BETWEEN 1 AND 128),
    github_login text CHECK (github_login IS NULL OR length(trim(github_login)) BETWEEN 1 AND 200),
    google_sub text UNIQUE CHECK (google_sub IS NULL OR length(trim(google_sub)) BETWEEN 1 AND 255),
    slack_team_id text CHECK (slack_team_id IS NULL OR slack_team_id ~ '^T[A-Z0-9]+$'),
    slack_user_id text CHECK (slack_user_id IS NULL OR slack_user_id ~ '^[UW][A-Z0-9]+$'),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    CHECK ((slack_team_id IS NULL) = (slack_user_id IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS auth_users_slack_identity_idx
    ON auth_users (slack_team_id, slack_user_id)
    WHERE slack_team_id IS NOT NULL AND slack_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS auth_project_roles (
    user_id text NOT NULL REFERENCES auth_users (user_id) ON DELETE CASCADE,
    project_key text NOT NULL CHECK (project_key ~ '^[A-Z][A-Z0-9_]{0,39}$'),
    role text NOT NULL CHECK (role IN ('viewer', 'operator', 'admin', 'owner')),
    granted_by text NOT NULL CHECK (length(trim(granted_by)) BETWEEN 1 AND 200),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (user_id, project_key)
);

CREATE INDEX IF NOT EXISTS auth_project_roles_project_idx
    ON auth_project_roles (project_key);

CREATE TABLE IF NOT EXISTS auth_sessions (
    session_id uuid PRIMARY KEY,
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
    csrf_token text NOT NULL CHECK (length(csrf_token) BETWEEN 32 AND 128),
    user_id text NOT NULL REFERENCES auth_users (user_id) ON DELETE CASCADE,
    provider text NOT NULL CHECK (provider IN ('github', 'google')),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    authenticated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    last_active_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz(3) NOT NULL,
    revoked_at timestamptz(3),
    user_agent text,
    ip_address text,
    CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS auth_sessions_user_active_idx
    ON auth_sessions (user_id, last_active_at DESC)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS auth_sessions_expires_at_idx
    ON auth_sessions (expires_at);

CREATE TABLE IF NOT EXISTS auth_oauth_states (
    state_hash text PRIMARY KEY CHECK (state_hash ~ '^[a-f0-9]{64}$'),
    provider text NOT NULL CHECK (provider IN ('github', 'google')),
    redirect_to text NOT NULL CHECK (length(trim(redirect_to)) BETWEEN 1 AND 500),
    code_verifier text NOT NULL CHECK (length(code_verifier) BETWEEN 32 AND 128),
    reauth_session_id uuid REFERENCES auth_sessions (session_id) ON DELETE CASCADE,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz(3) NOT NULL,
    consumed_at timestamptz(3),
    CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS auth_oauth_states_expires_at_idx
    ON auth_oauth_states (expires_at);

CREATE TABLE IF NOT EXISTS auth_service_tokens (
    token_id text PRIMARY KEY CHECK (length(trim(token_id)) BETWEEN 1 AND 128),
    name text NOT NULL UNIQUE CHECK (length(trim(name)) BETWEEN 1 AND 200),
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
    role text NOT NULL CHECK (role IN ('viewer', 'operator', 'admin', 'owner')),
    scopes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(scopes) > 0),
    project_keys text[],
    created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 200),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz(3),
    revoked_at timestamptz(3),
    last_used_at timestamptz(3)
);

CREATE TABLE IF NOT EXISTS auth_audit_events (
    event_id bigserial PRIMARY KEY,
    actor text NOT NULL CHECK (length(trim(actor)) BETWEEN 1 AND 200),
    action text NOT NULL CHECK (length(trim(action)) BETWEEN 1 AND 100),
    target_type text NOT NULL CHECK (length(trim(target_type)) BETWEEN 1 AND 64),
    target_id text NOT NULL CHECK (length(trim(target_id)) BETWEEN 1 AND 200),
    detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS auth_audit_events_created_at_idx
    ON auth_audit_events (created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON auth_users, auth_project_roles, auth_sessions, auth_oauth_states, auth_service_tokens TO control_writer;
GRANT SELECT, INSERT ON auth_audit_events TO control_writer;
GRANT USAGE, SELECT ON SEQUENCE auth_audit_events_event_id_seq TO control_writer;

GRANT SELECT ON auth_users, auth_project_roles, auth_audit_events TO event_reader;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_writer') THEN
        GRANT SELECT ON auth_service_tokens TO maintenance_writer;
        GRANT UPDATE (last_used_at) ON auth_service_tokens TO maintenance_writer;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_reader') THEN
        GRANT SELECT ON auth_users, auth_project_roles, auth_audit_events TO maintenance_reader;
    END IF;
END $$;
