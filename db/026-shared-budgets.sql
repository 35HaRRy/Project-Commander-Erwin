ALTER TABLE budget_accounts
    ADD COLUMN IF NOT EXISTS initial_ceiling_micros bigint,
    ADD COLUMN IF NOT EXISTS buffer_percent smallint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS step_ceiling_micros bigint,
    ADD COLUMN IF NOT EXISTS current_period text NOT NULL DEFAULT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM'),
    ADD COLUMN IF NOT EXISTS subscription_spent_micros bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS api_spent_micros bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS peak_committed_micros bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_reset_at timestamptz(3);

UPDATE budget_accounts
SET initial_ceiling_micros = ceiling_micros
WHERE initial_ceiling_micros IS NULL;

ALTER TABLE budget_accounts
    ALTER COLUMN initial_ceiling_micros SET NOT NULL,
    ADD CONSTRAINT budget_accounts_initial_ceiling_nonneg CHECK (initial_ceiling_micros >= 0),
    ADD CONSTRAINT budget_accounts_buffer_percent_range CHECK (buffer_percent = 0 OR buffer_percent BETWEEN 10 AND 15),
    ADD CONSTRAINT budget_accounts_step_ceiling_nonneg CHECK (step_ceiling_micros IS NULL OR step_ceiling_micros >= 0),
    ADD CONSTRAINT budget_accounts_current_period_format CHECK (current_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    ADD CONSTRAINT budget_accounts_subscription_spent_nonneg CHECK (subscription_spent_micros >= 0),
    ADD CONSTRAINT budget_accounts_api_spent_nonneg CHECK (api_spent_micros >= 0),
    ADD CONSTRAINT budget_accounts_peak_committed_nonneg CHECK (peak_committed_micros >= 0);

ALTER TABLE step_budget_reservations
    ADD COLUMN IF NOT EXISTS billing_mode text NOT NULL DEFAULT 'subscription',
    ADD COLUMN IF NOT EXISTS provider text,
    ADD COLUMN IF NOT EXISTS model text,
    ADD COLUMN IF NOT EXISTS input_tokens bigint,
    ADD COLUMN IF NOT EXISTS output_tokens bigint,
    ADD COLUMN IF NOT EXISTS input_price_micros_per_million bigint,
    ADD COLUMN IF NOT EXISTS output_price_micros_per_million bigint,
    ADD COLUMN IF NOT EXISTS period_month text NOT NULL DEFAULT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM');

ALTER TABLE step_budget_reservations
    ADD CONSTRAINT step_budget_reservations_billing_mode_check CHECK (billing_mode IN ('subscription', 'api')),
    ADD CONSTRAINT step_budget_reservations_input_tokens_nonneg CHECK (input_tokens IS NULL OR input_tokens >= 0),
    ADD CONSTRAINT step_budget_reservations_output_tokens_nonneg CHECK (output_tokens IS NULL OR output_tokens >= 0),
    ADD CONSTRAINT step_budget_reservations_input_price_nonneg CHECK (input_price_micros_per_million IS NULL OR input_price_micros_per_million >= 0),
    ADD CONSTRAINT step_budget_reservations_output_price_nonneg CHECK (output_price_micros_per_million IS NULL OR output_price_micros_per_million >= 0),
    ADD CONSTRAINT step_budget_reservations_period_month_format CHECK (period_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');

ALTER TABLE budget_events
    DROP CONSTRAINT IF EXISTS budget_events_event_type_check;

ALTER TABLE budget_events
    ADD CONSTRAINT budget_events_event_type_check CHECK (event_type IN (
        'reservation', 'settlement', 'release', 'warning', 'approval-required', 'parent-ceiling-blocked',
        'step-ceiling-blocked', 'buffer-blocked', 'increase-approved', 'increase-refused',
        'monthly-reset', 'account-configured'
    ));

CREATE TABLE budget_monthly_resets (
    reset_id text PRIMARY KEY,
    global_account_id text NOT NULL REFERENCES budget_accounts (account_id),
    closed_period text NOT NULL CHECK (closed_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    next_period text NOT NULL CHECK (next_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    trigger text NOT NULL,
    actor text NOT NULL,
    accounts_reset integer NOT NULL CHECK (accounts_reset >= 0),
    preserved_reserved_micros bigint NOT NULL CHECK (preserved_reserved_micros >= 0),
    reset_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (global_account_id, next_period)
);

CREATE TABLE budget_period_usage_snapshots (
    snapshot_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    reset_id text NOT NULL REFERENCES budget_monthly_resets (reset_id),
    account_id text NOT NULL REFERENCES budget_accounts (account_id),
    scope text NOT NULL CHECK (scope IN ('global', 'project', 'task')),
    period_month text NOT NULL CHECK (period_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    initial_ceiling_micros bigint NOT NULL CHECK (initial_ceiling_micros >= 0),
    ceiling_micros bigint NOT NULL CHECK (ceiling_micros >= 0),
    buffer_percent smallint NOT NULL CHECK (buffer_percent = 0 OR buffer_percent BETWEEN 10 AND 15),
    spent_micros bigint NOT NULL CHECK (spent_micros >= 0),
    subscription_spent_micros bigint NOT NULL CHECK (subscription_spent_micros >= 0),
    api_spent_micros bigint NOT NULL CHECK (api_spent_micros >= 0),
    reserved_micros bigint NOT NULL CHECK (reserved_micros >= 0),
    peak_committed_micros bigint NOT NULL CHECK (peak_committed_micros >= 0),
    warning_count integer NOT NULL DEFAULT 0 CHECK (warning_count >= 0),
    block_count integer NOT NULL DEFAULT 0 CHECK (block_count >= 0),
    recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (account_id, period_month)
);

CREATE INDEX budget_monthly_resets_global ON budget_monthly_resets (global_account_id, reset_at DESC);
CREATE INDEX budget_period_usage_snapshots_account ON budget_period_usage_snapshots (account_id, period_month DESC);
CREATE INDEX step_budget_reservations_task_period ON step_budget_reservations (task_account_id, period_month);

GRANT SELECT, INSERT ON budget_accounts TO event_writer, control_writer;
GRANT UPDATE (
    ceiling_micros, buffer_percent, step_ceiling_micros, current_period,
    reserved_micros, spent_micros, subscription_spent_micros, api_spent_micros,
    peak_committed_micros, last_reset_at
) ON budget_accounts TO event_writer, control_writer;
GRANT SELECT ON budget_accounts TO event_reader;

GRANT SELECT, INSERT ON step_budget_reservations TO event_writer, control_writer;
GRANT UPDATE (actual_cost_micros, status, terminal_outcome, settled_at, input_tokens, output_tokens)
    ON step_budget_reservations TO event_writer, control_writer;
GRANT SELECT ON step_budget_reservations TO event_reader;

GRANT SELECT, INSERT ON task_budget_decisions TO event_writer, control_writer;
GRANT SELECT ON task_budget_decisions TO event_reader;

GRANT SELECT, INSERT ON budget_events TO event_writer, control_writer;
GRANT SELECT ON budget_events TO event_reader;

GRANT SELECT, INSERT ON budget_monthly_resets TO event_writer, control_writer;
GRANT SELECT ON budget_monthly_resets TO event_reader;

GRANT SELECT, INSERT ON budget_period_usage_snapshots TO event_writer, control_writer;
GRANT SELECT ON budget_period_usage_snapshots TO event_reader;
