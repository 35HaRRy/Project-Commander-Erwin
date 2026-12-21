CREATE TABLE provider_capacity_policies (
    provider text PRIMARY KEY,
    billing_choice text NOT NULL CHECK (billing_choice IN ('subscription', 'paid-api')),
    quota_source text NOT NULL DEFAULT 'token-estimate' CHECK (quota_source IN ('provider-reading', 'token-estimate')),
    five_hour_limit_tokens bigint NOT NULL CHECK (five_hour_limit_tokens >= 0),
    five_hour_used_tokens bigint NOT NULL DEFAULT 0 CHECK (five_hour_used_tokens >= 0),
    five_hour_window_started_at timestamptz(3) NOT NULL,
    five_hour_reset_at timestamptz(3) NOT NULL,
    five_hour_full_until timestamptz(3),
    weekly_limit_tokens bigint NOT NULL CHECK (weekly_limit_tokens >= 0),
    weekly_used_tokens bigint NOT NULL DEFAULT 0 CHECK (weekly_used_tokens >= 0),
    week_started_at timestamptz(3) NOT NULL,
    weekly_reset_at timestamptz(3) NOT NULL,
    weekly_full_until timestamptz(3),
    pace_buffer_percent smallint NOT NULL DEFAULT 5 CHECK (pace_buffer_percent BETWEEN 0 AND 25),
    pace_status text NOT NULL DEFAULT 'within-pace' CHECK (pace_status IN ('within-pace', 'awaiting-decision', 'decided')),
    active_pace_decision text CHECK (
        active_pace_decision IS NULL OR active_pace_decision IN (
            'move-to-fallback',
            'postpone-low-priority',
            'continue-past-pace',
            'stop-all-new-work'
        )
    ),
    pace_decision_actor text,
    pace_decision_reason text,
    pace_decided_at timestamptz(3),
    last_reading_at timestamptz(3),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    CHECK (five_hour_reset_at > five_hour_window_started_at),
    CHECK (weekly_reset_at > week_started_at)
);

CREATE TABLE provider_capacity_steps (
    step_check_id text PRIMARY KEY,
    budget_reservation_id text NOT NULL,
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run >= 1),
    step_number smallint NOT NULL CHECK (step_number BETWEEN 1 AND 11),
    requested_provider text NOT NULL REFERENCES provider_capacity_policies (provider),
    assigned_provider text NOT NULL REFERENCES provider_capacity_policies (provider),
    assigned_model text,
    billing_choice text NOT NULL CHECK (billing_choice IN ('subscription', 'paid-api')),
    priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'critical')),
    estimated_tokens bigint NOT NULL CHECK (estimated_tokens >= 0),
    actual_tokens bigint CHECK (actual_tokens IS NULL OR actual_tokens >= 0),
    decision_status text NOT NULL CHECK (
        decision_status IN (
            'allowed',
            'fallback',
            'wait',
            'paused-for-pace-decision',
            'postponed-low-priority',
            'stopped-by-pace-decision'
        )
    ),
    lifecycle_status text NOT NULL DEFAULT 'running' CHECK (lifecycle_status IN ('running', 'completed', 'blocked')),
    started_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz(3)
);

CREATE TABLE provider_capacity_notifications (
    notification_id text PRIMARY KEY,
    provider text NOT NULL REFERENCES provider_capacity_policies (provider),
    event_type text NOT NULL CHECK (
        event_type IN (
            'five-hour-window-full',
            'provider-limit-error',
            'interactive-reserve-reached',
            'weekly-pace-exceeded',
            'fallback-selected',
            'waiting-for-reset',
            'pace-decision-recorded',
            'pace-reset'
        )
    ),
    billing_choice text NOT NULL CHECK (billing_choice IN ('subscription', 'paid-api')),
    reason text NOT NULL,
    reset_at timestamptz(3),
    fallback_provider text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE provider_pace_resets (
    reset_id text PRIMARY KEY,
    provider text NOT NULL REFERENCES provider_capacity_policies (provider),
    closed_week_started_at timestamptz(3) NOT NULL,
    next_week_started_at timestamptz(3) NOT NULL,
    next_weekly_reset_at timestamptz(3) NOT NULL,
    closed_weekly_used_tokens bigint NOT NULL CHECK (closed_weekly_used_tokens >= 0),
    cleared_pace_decision text,
    preserved_running_steps integer NOT NULL DEFAULT 0 CHECK (preserved_running_steps >= 0),
    trigger text NOT NULL,
    actor text NOT NULL,
    reset_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (provider, next_week_started_at)
);

CREATE INDEX provider_capacity_steps_provider_lifecycle
    ON provider_capacity_steps (assigned_provider, lifecycle_status, started_at DESC);
CREATE INDEX provider_capacity_steps_reservation
    ON provider_capacity_steps (budget_reservation_id);
CREATE INDEX provider_capacity_notifications_provider_created
    ON provider_capacity_notifications (provider, created_at DESC);
CREATE INDEX provider_pace_resets_provider_reset
    ON provider_pace_resets (provider, reset_at DESC);

GRANT SELECT, INSERT, UPDATE ON provider_capacity_policies TO event_writer, control_writer;
GRANT SELECT ON provider_capacity_policies TO event_reader;

GRANT SELECT, INSERT ON provider_capacity_steps TO event_writer, control_writer;
GRANT UPDATE (actual_tokens, lifecycle_status, completed_at)
    ON provider_capacity_steps TO event_writer, control_writer;
GRANT SELECT ON provider_capacity_steps TO event_reader;

GRANT SELECT, INSERT ON provider_capacity_notifications TO event_writer, control_writer;
GRANT SELECT ON provider_capacity_notifications TO event_reader;

GRANT SELECT, INSERT ON provider_pace_resets TO event_writer, control_writer;
GRANT SELECT ON provider_pace_resets TO event_reader;
