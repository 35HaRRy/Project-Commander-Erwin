CREATE TABLE IF NOT EXISTS subscription_accounts (
    account_id uuid PRIMARY KEY,
    provider text NOT NULL CHECK (provider IN ('claude-code', 'codex')),
    account_alias text NOT NULL CHECK (length(account_alias) BETWEEN 1 AND 200),
    connection_state text NOT NULL CHECK (connection_state IN ('available', 'unavailable', 'disconnected')),
    connection_revision uuid NOT NULL DEFAULT gen_random_uuid(),
    validation_status text NOT NULL CHECK (validation_status IN ('available', 'unavailable')),
    billing jsonb NOT NULL,
    connection_config jsonb NOT NULL,
    capabilities jsonb NOT NULL,
    validation_sample jsonb NOT NULL,
    unavailable_reasons jsonb NOT NULL,
    validation_id uuid,
    validated_at timestamptz(3),
    connected_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    disconnected_at timestamptz(3),
    disconnect_actor text,
    disconnect_reason text,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (provider, account_alias),
    CHECK (jsonb_typeof(billing) = 'object'),
    CHECK (jsonb_typeof(connection_config) = 'object'),
    CHECK (jsonb_typeof(capabilities) = 'object'),
    CHECK (jsonb_typeof(validation_sample) = 'object'),
    CHECK (jsonb_typeof(unavailable_reasons) = 'array'),
    CHECK ((connection_state = 'disconnected') = (disconnected_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS subscription_account_validations (
    validation_id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES subscription_accounts (account_id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('available', 'unavailable')),
    report jsonb NOT NULL,
    validated_at timestamptz(3) NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    CHECK (jsonb_typeof(report) = 'object')
);

CREATE TABLE IF NOT EXISTS run_subscription_account_references (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    role text NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
    account_id uuid NOT NULL REFERENCES subscription_accounts (account_id),
    FOREIGN KEY (jira_key, run) REFERENCES run_pinned_versions (jira_key, run),
    pinned_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run, role)
);

CREATE INDEX IF NOT EXISTS run_subscription_account_references_account
    ON run_subscription_account_references (account_id);
CREATE INDEX IF NOT EXISTS subscription_account_validations_account
    ON subscription_account_validations (account_id, validated_at DESC);

ALTER TABLE subscription_accounts
    ADD COLUMN IF NOT EXISTS connection_revision uuid NOT NULL DEFAULT gen_random_uuid();

DROP INDEX IF EXISTS subscription_accounts_provider_config_home_active;
CREATE UNIQUE INDEX subscription_accounts_provider_config_home_active
    ON subscription_accounts (provider, COALESCE(connection_config->>'configHome', ''));


ALTER TABLE control_actions DROP CONSTRAINT IF EXISTS control_actions_action_check;
ALTER TABLE control_actions ADD CONSTRAINT control_actions_action_check
  CHECK (action IN (
    'kill-switch',
    'subscription-connect',
    'subscription-sign-in',
    'subscription-sign-out',
    'subscription-disconnect',
    'subscription-remove'
  ));

GRANT SELECT ON subscription_accounts TO event_reader;
GRANT SELECT ON subscription_accounts TO event_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON subscription_accounts TO control_writer;
GRANT SELECT ON subscription_account_validations TO event_reader;
GRANT SELECT, INSERT ON subscription_account_validations TO control_writer;
GRANT SELECT ON run_subscription_account_references TO event_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON run_subscription_account_references TO control_writer;
