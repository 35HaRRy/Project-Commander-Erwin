CREATE TABLE provider_routing_models (
    model_key text PRIMARY KEY,
    provider text NOT NULL,
    model text NOT NULL,
    tier text NOT NULL CHECK (tier IN ('cheap', 'mid', 'top')),
    rank integer NOT NULL DEFAULT 0 CHECK (rank >= 0),
    adapter text NOT NULL,
    is_free boolean NOT NULL DEFAULT false,
    billing_choices text[] NOT NULL CHECK (cardinality(billing_choices) >= 1),
    enabled boolean NOT NULL DEFAULT false,
    is_optional boolean NOT NULL DEFAULT true,
    adapter_supported boolean NOT NULL DEFAULT false,
    adapter_verified_at timestamptz(3),
    terms_verified boolean NOT NULL DEFAULT false,
    terms_reference text,
    terms_verified_at timestamptz(3),
    pricing_verified boolean NOT NULL DEFAULT false,
    input_price_micro_usd_per_million bigint CHECK (
        input_price_micro_usd_per_million IS NULL OR input_price_micro_usd_per_million >= 0
    ),
    output_price_micro_usd_per_million bigint CHECK (
        output_price_micro_usd_per_million IS NULL OR output_price_micro_usd_per_million >= 0
    ),
    pricing_verified_at timestamptz(3),
    data_use_policy_verified boolean NOT NULL DEFAULT false,
    data_retention_policy text,
    trains_on_customer_data boolean NOT NULL DEFAULT false,
    data_use_verified_at timestamptz(3),
    evaluation_passed boolean NOT NULL DEFAULT false,
    evaluation_reference text,
    evaluation_score double precision CHECK (
        evaluation_score IS NULL OR (evaluation_score >= 0 AND evaluation_score <= 1)
    ),
    evaluated_at timestamptz(3),
    updated_by text,
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE provider_routing_health (
    provider text PRIMARY KEY,
    state text NOT NULL DEFAULT 'healthy' CHECK (
        state IN ('healthy', 'outage', 'connection-lost', 'rate-limited')
    ),
    reason text,
    updated_by text NOT NULL DEFAULT 'system',
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE provider_routing_sessions (
    session_id text PRIMARY KEY,
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run >= 1),
    step_number smallint NOT NULL CHECK (step_number BETWEEN 1 AND 11),
    role text NOT NULL CHECK (
        role IN ('planner', 'implementer', 'test-writer', 'reviewer', 'ops-triage', 'retro')
    ),
    attempt_number integer NOT NULL CHECK (attempt_number >= 1),
    round integer NOT NULL CHECK (round >= 1),
    previous_session_id text REFERENCES provider_routing_sessions (session_id),
    requested_tier text NOT NULL CHECK (requested_tier IN ('cheap', 'mid', 'top')),
    tier text NOT NULL CHECK (tier IN ('cheap', 'mid', 'top')),
    effort text NOT NULL CHECK (effort IN ('low', 'medium', 'high')),
    model_key text NOT NULL REFERENCES provider_routing_models (model_key),
    model text NOT NULL,
    provider text NOT NULL,
    adapter text NOT NULL,
    selection text NOT NULL CHECK (
        selection IN ('primary', 'fallback', 'tier-promotion', 'effort-escalation', 'tier-escalation')
    ),
    promoted_from_tier text CHECK (
        promoted_from_tier IS NULL OR promoted_from_tier IN ('cheap', 'mid', 'top')
    ),
    security_sensitive boolean NOT NULL DEFAULT false,
    billing_choice text CHECK (
        billing_choice IS NULL OR billing_choice IN ('subscription', 'paid-api')
    ),
    project_confidential boolean NOT NULL DEFAULT false,
    permitted_providers text[],
    implementer_actual_provider text,
    status text NOT NULL DEFAULT 'active' CHECK (
        status IN ('active', 'completed', 'handed-off', 'escalated-to-human')
    ),
    handoff_summary jsonb,
    skipped_candidates jsonb NOT NULL DEFAULT '[]'::jsonb,
    reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    closed_at timestamptz(3)
);

CREATE TABLE provider_routing_interventions (
    intervention_id text PRIMARY KEY,
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run >= 1),
    step_number smallint NOT NULL CHECK (step_number BETWEEN 1 AND 11),
    role text NOT NULL CHECK (
        role IN ('planner', 'implementer', 'test-writer', 'reviewer', 'ops-triage', 'retro')
    ),
    session_id text REFERENCES provider_routing_sessions (session_id),
    trigger text NOT NULL,
    reason text NOT NULL CHECK (
        reason IN ('no-eligible-provider', 'top-tier-exhausted', 'loop-limit-reached')
    ),
    failure_context text,
    skipped_candidates jsonb NOT NULL DEFAULT '[]'::jsonb,
    reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX provider_routing_models_tier_rank
    ON provider_routing_models (tier, rank, model_key);
CREATE INDEX provider_routing_sessions_run_role_created
    ON provider_routing_sessions (jira_key, run, role, created_at DESC);
CREATE INDEX provider_routing_interventions_run_created
    ON provider_routing_interventions (jira_key, run, created_at DESC);

INSERT INTO provider_routing_models (
    model_key, provider, model, tier, rank, adapter, is_free, billing_choices,
    enabled, is_optional, adapter_supported, adapter_verified_at,
    terms_verified, terms_reference, terms_verified_at,
    pricing_verified, input_price_micro_usd_per_million, output_price_micro_usd_per_million, pricing_verified_at,
    data_use_policy_verified, data_retention_policy, trains_on_customer_data, data_use_verified_at,
    evaluation_passed, evaluation_reference, evaluation_score, evaluated_at, updated_by
) VALUES
    (
        'anthropic:Haiku', 'anthropic', 'Haiku', 'cheap', 0, 'claude-code', false,
        ARRAY['subscription', 'paid-api'], true, false,
        true, '2026-12-01T00:00:00.000Z',
        true, 'anthropic-stage1-terms@2026-12', '2026-12-01T00:00:00.000Z',
        true, 1000000, 5000000, '2026-12-01T00:00:00.000Z',
        true, 'commercial-zero-training', false, '2026-12-01T00:00:00.000Z',
        true, 'stage1-routing@1.0.0', 0.85, '2026-12-01T00:00:00.000Z', 'seed'
    ),
    (
        'opencode:DeepSeek V4.1 Flash Free', 'opencode', 'DeepSeek V4.1 Flash Free', 'cheap', 1, 'opencode', true,
        ARRAY['subscription', 'paid-api'], false, true,
        false, NULL,
        false, NULL, NULL,
        false, NULL, NULL, NULL,
        false, NULL, true, NULL,
        false, NULL, NULL, NULL, 'seed'
    ),
    (
        'tera:Tera', 'tera', 'Tera', 'cheap', 2, 'opencode', false,
        ARRAY['paid-api'], false, true,
        false, NULL,
        false, NULL, NULL,
        false, NULL, NULL, NULL,
        false, NULL, false, NULL,
        false, NULL, NULL, NULL, 'seed'
    ),
    (
        'anthropic:Sonnet', 'anthropic', 'Sonnet', 'mid', 0, 'claude-code', false,
        ARRAY['subscription', 'paid-api'], true, false,
        true, '2026-12-01T00:00:00.000Z',
        true, 'anthropic-stage1-terms@2026-12', '2026-12-01T00:00:00.000Z',
        true, 3000000, 15000000, '2026-12-01T00:00:00.000Z',
        true, 'commercial-zero-training', false, '2026-12-01T00:00:00.000Z',
        true, 'stage1-routing@1.0.0', 0.91, '2026-12-01T00:00:00.000Z', 'seed'
    ),
    (
        'sol:Sol', 'sol', 'Sol', 'mid', 1, 'opencode', false,
        ARRAY['paid-api'], false, true,
        false, NULL,
        false, NULL, NULL,
        false, NULL, NULL, NULL,
        false, NULL, false, NULL,
        false, NULL, NULL, NULL, 'seed'
    ),
    (
        'anthropic:Opus', 'anthropic', 'Opus', 'top', 0, 'claude-code', false,
        ARRAY['subscription', 'paid-api'], true, false,
        true, '2026-12-01T00:00:00.000Z',
        true, 'anthropic-stage1-terms@2026-12', '2026-12-01T00:00:00.000Z',
        true, 15000000, 75000000, '2026-12-01T00:00:00.000Z',
        true, 'commercial-zero-training', false, '2026-12-01T00:00:00.000Z',
        true, 'stage1-routing@1.0.0', 0.96, '2026-12-01T00:00:00.000Z', 'seed'
    ),
    (
        'openai:gpt-5.1-codex', 'openai', 'gpt-5.1-codex', 'top', 1, 'codex', false,
        ARRAY['subscription', 'paid-api'], true, false,
        true, '2026-12-01T00:00:00.000Z',
        true, 'openai-stage1-terms@2026-12', '2026-12-01T00:00:00.000Z',
        true, 10000000, 40000000, '2026-12-01T00:00:00.000Z',
        true, 'commercial-zero-training', false, '2026-12-01T00:00:00.000Z',
        true, 'stage-1-development Agents and Subscriptions default', 0.94, '2026-12-01T00:00:00.000Z', 'seed'
    ),
    (
        'astra:Astra', 'astra', 'Astra', 'top', 2, 'opencode', false,
        ARRAY['paid-api'], false, true,
        false, NULL,
        false, NULL, NULL,
        false, NULL, NULL, NULL,
        false, NULL, false, NULL,
        false, NULL, NULL, NULL, 'seed'
    )
ON CONFLICT (model_key) DO NOTHING;

GRANT SELECT, INSERT, UPDATE ON provider_routing_models TO event_writer, control_writer;
GRANT SELECT ON provider_routing_models TO event_reader;

GRANT SELECT, INSERT, UPDATE ON provider_routing_health TO event_writer, control_writer;
GRANT SELECT ON provider_routing_health TO event_reader;

GRANT SELECT, INSERT ON provider_routing_sessions TO event_writer, control_writer;
GRANT UPDATE (status, closed_at) ON provider_routing_sessions TO event_writer, control_writer;
GRANT SELECT ON provider_routing_sessions TO event_reader;

GRANT SELECT, INSERT ON provider_routing_interventions TO event_writer, control_writer;
GRANT SELECT ON provider_routing_interventions TO event_reader;
