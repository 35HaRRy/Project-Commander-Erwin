CREATE TABLE run_policy_pins (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    project_key text NOT NULL,
    policy_missing boolean NOT NULL,
    confidential boolean NOT NULL,
    permitted_providers text[] NOT NULL,
    pinned_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (jira_key, run),
    CHECK (NOT policy_missing OR cardinality(permitted_providers) = 0)
);

-- Reviewer rows that run only when provider separation has been waived by consent.
-- They stay out of the operator-facing decision table.
ALTER TABLE agent_assignment_decision_options
    ADD COLUMN operator_selectable boolean NOT NULL DEFAULT true;

INSERT INTO agent_assignment_decision_options
    (decision_key, role, agent, model, model_provider, tier, default_rank, execution, operator_selectable)
VALUES
    ('consent-reviewer-claude-opus', 'reviewer', 'claude-code', 'Opus', 'anthropic', 'top', 1, '{"protocol":"acp","modelConfigId":"model"}', false),
    ('consent-reviewer-claude-sonnet', 'reviewer', 'claude-code', 'Sonnet', 'anthropic', 'mid', 2, '{"protocol":"acp","modelConfigId":"model"}', false);

CREATE TABLE project_review_consents (
    consent_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_key text NOT NULL CHECK (project_key ~ '^[A-Z][A-Z0-9_]{0,39}$'),
    kind text NOT NULL CHECK (kind IN ('standing', 'outage')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
    awaited_providers text[] NOT NULL,
    granted_by text NOT NULL CHECK (length(trim(granted_by)) > 0),
    granted_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    ended_by text,
    ended_at timestamptz(3),
    end_reason text CHECK (end_reason IN ('revoked', 'second-provider-available', 'interruption-ended')),
    CHECK ((status = 'active') = (ended_at IS NULL)),
    CHECK ((status = 'active') = (end_reason IS NULL)),
    CHECK ((status = 'revoked') = (ended_by IS NOT NULL))
);

CREATE UNIQUE INDEX project_review_consents_one_active
    ON project_review_consents (project_key) WHERE status = 'active';
CREATE INDEX project_review_consents_history
    ON project_review_consents (project_key, granted_at DESC);

CREATE TABLE run_review_holds (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    project_key text NOT NULL,
    workflow_id text NOT NULL,
    stage text NOT NULL CHECK (stage IN ('intake', 'independent-review')),
    reason text NOT NULL CHECK (reason IN ('no-second-provider', 'provider-outage')),
    continue_available boolean NOT NULL,
    status text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released')),
    held_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    released_at timestamptz(3),
    PRIMARY KEY (jira_key, run),
    CHECK ((status = 'held') = (released_at IS NULL))
);

CREATE INDEX run_review_holds_open ON run_review_holds (project_key) WHERE status = 'held';

CREATE TABLE review_policy_notices (
    notice_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_key text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('hold', 'consent-expired')),
    detail text NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    claimed_at timestamptz(3),
    sent_at timestamptz(3)
);

CREATE INDEX review_policy_notices_unsent
    ON review_policy_notices (project_key, created_at) WHERE sent_at IS NULL;

CREATE FUNCTION notice_expired_review_consent() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    INSERT INTO public.review_policy_notices (project_key, kind, detail)
    VALUES (NEW.project_key, 'consent-expired', CASE NEW.end_reason
        WHEN 'second-provider-available' THEN 'A second provider is available again. Review consent expired and reviews use a separate provider.'
        ELSE 'The provider interruption changed. The temporary review consent expired.'
    END);
    RETURN NULL;
END;
$$;

CREATE TRIGGER project_review_consents_expired
    AFTER UPDATE OF status ON project_review_consents
    FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'expired')
    EXECUTE FUNCTION notice_expired_review_consent();

-- Restoration is recorded when it happens. Consent must not survive a provider that
-- returned and failed again while no Run was evaluating it. A provider counts as returned
-- only while current Project policy permits it. Null arguments match every provider or Project.
-- Mirror accountHasExecutableEvidence/accountSupportsModel for the persisted candidate rows.
CREATE FUNCTION review_account_model_eligible(account public.subscription_accounts, wanted_model text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
    SELECT account.connection_state = 'available' AND account.validation_status = 'available'
              AND account.capabilities #>> '{authentication,status}' = 'verified'
              AND account.capabilities #> '{acp,protocolVersion}' = '1'::jsonb
              AND account.capabilities #>> '{acp,modelSelection}' = 'verified'
              AND account.validation_sample -> 'sessionCreated' = 'true'::jsonb
              AND account.validation_sample -> 'modelSelectionVerified' = 'true'::jsonb
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(CASE
                  WHEN jsonb_typeof(account.capabilities #> '{acp,availableModels}') = 'array'
                  THEN account.capabilities #> '{acp,availableModels}' ELSE '[]'::jsonb END) AS available_model(entry)
                WHERE jsonb_typeof(available_model.entry -> 'value') = 'string' AND (
                  lower(available_model.entry ->> 'value') = lower(trim(wanted_model))
                  OR (account.provider = 'claude-code' AND lower(wanted_model) IN ('opus', 'sonnet', 'haiku')
                    AND EXISTS (
                      SELECT 1 FROM unnest(ARRAY[available_model.entry->>'value', available_model.entry->>'name', available_model.entry->>'description']) AS model_field(value)
                      WHERE lower(model_field.value) ~ ('(^|[^a-z0-9])' || lower(wanted_model) || '([^a-z0-9]|$)')))));
$$;

-- Resolve the default role account from the same persisted decision and validation evidence.
-- Existing explicit Project/global overrides keep precedence, including a missing alias.
CREATE FUNCTION effective_review_billing_account(changed_project text, wanted_role text)
RETURNS TABLE(agent text, account_alias text)
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
    WITH configured AS (
        SELECT version.assignments -> wanted_role AS assignment
        FROM public.agent_assignment_versions version
        WHERE version.status = 'active'
          AND (version.scope_type = 'global' OR version.project_key = changed_project)
          AND version.assignments ? wanted_role
        ORDER BY (version.scope_type = 'project') DESC LIMIT 1
    ), default_account AS (
        SELECT account.provider, account.account_alias
        FROM public.agent_assignment_decision_options decision
        JOIN public.subscription_accounts account ON account.provider = decision.agent
        WHERE decision.role = wanted_role AND decision.operator_selectable
          AND ((wanted_role = 'implementer' AND decision.agent = 'claude-code' AND decision.model = 'Sonnet')
            OR (wanted_role = 'reviewer' AND decision.agent = 'codex' AND decision.model = 'gpt-5.1-codex'))
          AND public.review_account_model_eligible(account, decision.model)
        ORDER BY decision.default_rank, decision.decision_key, account.account_alias COLLATE "und-x-icu"
        LIMIT 1
    )
    SELECT configured.assignment ->> 'agent', configured.assignment ->> 'accountAlias' FROM configured
    UNION ALL SELECT provider, default_account.account_alias FROM default_account WHERE NOT EXISTS (SELECT 1 FROM configured);
$$;

-- The worker can only mark the exact still-current validated account interrupted.
-- No provider-wide update; a subsequent successful operator validation restores it.
CREATE FUNCTION mark_reviewer_account_interrupted(target_account uuid, expected_revision uuid, expected_validation uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    WITH interrupted AS (
        UPDATE public.subscription_accounts a
           SET connection_state = 'unavailable',
               unavailable_reasons = '[{"code":"authentication-unverified","detail":"Reviewer ACP auth/status explicitly reported unauthenticated."}]'::jsonb,
               updated_at = clock_timestamp()
         WHERE a.account_id = target_account AND a.connection_revision = expected_revision
           AND a.validation_id = expected_validation AND a.connection_state = 'available'
           AND a.validation_status = 'available'
        RETURNING 1
    ) SELECT EXISTS (SELECT 1 FROM interrupted);
$$;
REVOKE ALL ON FUNCTION mark_reviewer_account_interrupted(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mark_reviewer_account_interrupted(uuid, uuid, uuid) TO event_writer;

CREATE FUNCTION expire_restored_review_consents(restored_provider text, changed_project text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    UPDATE public.project_review_consents consent
    SET status = 'expired', ended_at = clock_timestamp(), end_reason = 'second-provider-available'
    WHERE consent.status = 'active'
      AND (changed_project IS NULL OR consent.project_key = changed_project)
      AND EXISTS (
        SELECT 1 FROM unnest(consent.awaited_providers) AS awaited(provider)
        WHERE (restored_provider IS NULL OR awaited.provider = restored_provider)
          AND NOT EXISTS (
            SELECT 1 FROM public.provider_routing_health health
            WHERE health.provider = awaited.provider AND health.state <> 'healthy')
          AND EXISTS (
            SELECT 1 FROM public.subscription_accounts account
            JOIN public.agent_assignment_decision_options decision
              ON decision.role = 'reviewer' AND decision.agent = account.provider
            WHERE decision.model_provider = awaited.provider
              AND decision.tier IN ('mid', 'top')
              AND public.review_account_model_eligible(account, decision.model)
              AND (
                account.billing ->> 'choice' = 'subscription'
                OR (account.billing ->> 'choice' = 'paid-api'
                    AND account.billing -> 'paidApiOptIn' = 'true'::jsonb
                    AND EXISTS (
                      SELECT 1 FROM unnest(ARRAY['implementer', 'reviewer']) AS assignment_role(name)
                      CROSS JOIN LATERAL public.effective_review_billing_account(consent.project_key, assignment_role.name) configured
                      WHERE configured.agent = account.provider
                        AND configured.account_alias = account.account_alias))))
          AND (
            SELECT COALESCE(bool_and(EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(source.providers) AS permitted(provider)
                WHERE lower(trim(permitted.provider)) = awaited.provider)), false)
            FROM (
                SELECT settings -> 'permittedProviders' AS providers
                FROM public.project_lifecycle WHERE project_key = consent.project_key
                UNION ALL
                SELECT project_policy -> 'permittedProviders'
                FROM public.agent_assignment_versions
                WHERE scope_type = 'project' AND project_key = consent.project_key AND status = 'active'
            ) source
            WHERE jsonb_typeof(source.providers) = 'array')
      );
$$;

CREATE FUNCTION expire_review_consent_on_account() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    restored text;
BEGIN
    IF NEW.connection_state <> 'available' OR NEW.validation_status <> 'available' THEN RETURN NULL; END IF;
    FOR restored IN
        SELECT DISTINCT model_provider FROM public.agent_assignment_decision_options
        WHERE role = 'reviewer' AND agent = NEW.provider
    LOOP
        PERFORM public.expire_restored_review_consents(restored, NULL);
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER subscription_accounts_restore_review_separation
    AFTER INSERT OR UPDATE OF connection_state, validation_status, capabilities, validation_sample, billing ON subscription_accounts
    FOR EACH ROW EXECUTE FUNCTION expire_review_consent_on_account();

CREATE FUNCTION expire_review_consent_on_health() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    PERFORM public.expire_restored_review_consents(NEW.provider, NULL);
    RETURN NULL;
END;
$$;

CREATE TRIGGER provider_routing_health_restore_review_separation
    AFTER UPDATE OF state ON provider_routing_health
    FOR EACH ROW WHEN (OLD.state <> 'healthy' AND NEW.state = 'healthy')
    EXECUTE FUNCTION expire_review_consent_on_health();

CREATE FUNCTION expire_review_consent_on_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    PERFORM public.expire_restored_review_consents(NULL, NEW.project_key);
    RETURN NULL;
END;
$$;

CREATE TRIGGER project_lifecycle_restore_review_separation
    AFTER UPDATE OF settings ON project_lifecycle
    FOR EACH ROW WHEN (OLD.settings -> 'permittedProviders' IS DISTINCT FROM NEW.settings -> 'permittedProviders')
    EXECUTE FUNCTION expire_review_consent_on_policy();

CREATE TRIGGER agent_assignment_versions_restore_review_separation
    AFTER UPDATE OF status ON agent_assignment_versions
    FOR EACH ROW WHEN (NEW.status = 'active' AND OLD.status <> 'active')
    EXECUTE FUNCTION expire_review_consent_on_policy();

REVOKE ALL ON FUNCTION expire_restored_review_consents(text, text) FROM PUBLIC;

ALTER TABLE independent_review_runs
    ADD COLUMN reviewer_model text,
    ADD COLUMN reviewer_separation text NOT NULL DEFAULT 'different-provider'
        CHECK (reviewer_separation IN ('different-provider', 'different-model', 'isolated-session')),
    ADD COLUMN review_consent_id uuid REFERENCES project_review_consents (consent_id),
    DROP CONSTRAINT independent_review_runs_check,
    ADD CONSTRAINT independent_review_runs_separation_check CHECK (
        (lower(implementation_provider) <> lower(reviewer_provider)
            AND reviewer_separation = 'different-provider' AND review_consent_id IS NULL)
        OR (lower(implementation_provider) = lower(reviewer_provider)
            AND reviewer_separation <> 'different-provider' AND review_consent_id IS NOT NULL)
    );

-- Before this migration every saved review was required to be independent.
-- Preserve that known legacy provenance without inventing a historical model id.
UPDATE independent_review_runs r
SET rounds = COALESCE((
    SELECT jsonb_agg(round_entry || '{"reviewAuthorization":{"separation":"different-provider","consentId":null},"reviewerModel":null}'::jsonb ORDER BY ord)
    FROM jsonb_array_elements(r.rounds) WITH ORDINALITY AS historic(round_entry, ord)
), '[]'::jsonb)
WHERE jsonb_typeof(rounds) = 'array';

-- The top-level columns describe the current Reviewer, while each retained round
-- is evidence of its original session (including a consent which may now be expired).
CREATE FUNCTION validate_independent_review_round_authorization() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
    round_entry jsonb;
    auth jsonb;
    round_provider text;
    prior_round jsonb;
    project text := split_part(NEW.jira_key, '-', 1);
BEGIN
    IF NEW.review_consent_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.project_review_consents
        WHERE consent_id = NEW.review_consent_id AND project_key = project
    ) THEN
        RAISE EXCEPTION 'Independent review consent belongs to another Project' USING ERRCODE = '23514';
    END IF;
    FOR round_entry IN SELECT value FROM jsonb_array_elements(NEW.rounds)
    LOOP
        auth := round_entry -> 'reviewAuthorization';
        round_provider := round_entry #>> '{review,provider}';
        IF auth IS NULL THEN
            -- Historical report fixtures and older independent-only writers may have
            -- omitted round metadata, but omission cannot authorize same-provider review.
            IF lower(COALESCE(round_provider, NEW.reviewer_provider)) = lower(NEW.implementation_provider) THEN
                RAISE EXCEPTION 'Same-provider review round needs original consent evidence' USING ERRCODE = '23514';
            END IF;
        ELSIF auth ->> 'separation' = 'different-provider' THEN
            IF auth ->> 'consentId' IS NOT NULL OR lower(round_provider) = lower(NEW.implementation_provider) THEN
                RAISE EXCEPTION 'Independent round authorization does not match its provider' USING ERRCODE = '23514';
            END IF;
        ELSIF auth ->> 'separation' IN ('different-model', 'isolated-session') THEN
            IF round_provider IS NULL OR lower(round_provider) <> lower(NEW.implementation_provider)
               OR NOT EXISTS (
                    SELECT 1 FROM public.project_review_consents
                    WHERE consent_id::text = auth ->> 'consentId' AND project_key = project
               ) THEN
                RAISE EXCEPTION 'Same-provider round has no matching Project consent' USING ERRCODE = '23514';
            END IF;
        ELSE
            RAISE EXCEPTION 'Invalid review round authorization' USING ERRCODE = '23514';
        END IF;
        IF TG_OP = 'UPDATE' THEN
            FOR prior_round IN SELECT value FROM jsonb_array_elements(OLD.rounds)
            WHERE value -> 'round' = round_entry -> 'round'
              AND value #>> '{review,sessionId}' = round_entry #>> '{review,sessionId}'
            LOOP
                IF prior_round ? 'reviewAuthorization'
                    AND (prior_round -> 'reviewAuthorization' IS DISTINCT FROM auth
                         OR prior_round -> 'reviewerModel' IS DISTINCT FROM round_entry -> 'reviewerModel') THEN
                    RAISE EXCEPTION 'Retained review session authorization cannot be rewritten' USING ERRCODE = '23514';
                END IF;
            END LOOP;
        END IF;
    END LOOP;
    RETURN NEW;
END;
$$;
CREATE TRIGGER independent_review_round_authorization
    BEFORE INSERT OR UPDATE OF rounds, review_consent_id, reviewer_separation, implementation_provider, reviewer_provider
    ON independent_review_runs FOR EACH ROW EXECUTE FUNCTION validate_independent_review_round_authorization();

ALTER TABLE provider_routing_sessions
    ADD COLUMN review_consent_id uuid REFERENCES project_review_consents (consent_id),
    ADD CONSTRAINT provider_routing_sessions_review_separation_check CHECK (
        role <> 'reviewer' OR implementer_actual_provider IS NULL
        OR lower(provider) <> lower(implementer_actual_provider) OR review_consent_id IS NOT NULL
    ) NOT VALID;

GRANT SELECT, INSERT ON run_policy_pins TO event_writer;
GRANT SELECT ON run_policy_pins TO control_writer, event_reader;
GRANT SELECT ON project_review_consents TO event_writer, event_reader;
GRANT UPDATE (status, ended_at, end_reason) ON project_review_consents TO event_writer;
GRANT SELECT, INSERT ON project_review_consents TO control_writer;
GRANT UPDATE (status, ended_by, ended_at, end_reason) ON project_review_consents TO control_writer;
GRANT SELECT, INSERT ON run_review_holds TO event_writer;
GRANT UPDATE (stage, reason, continue_available, status, held_at, released_at) ON run_review_holds TO event_writer;
GRANT SELECT ON run_review_holds TO control_writer, event_reader;
GRANT SELECT, INSERT ON review_policy_notices TO event_writer;
GRANT UPDATE (claimed_at, sent_at) ON review_policy_notices TO event_writer;
GRANT SELECT ON review_policy_notices TO control_writer, event_reader;
GRANT UPDATE (reviewer_model, reviewer_separation, review_consent_id) ON independent_review_runs TO event_writer;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_reader') THEN
        GRANT SELECT ON run_policy_pins, project_review_consents, run_review_holds, review_policy_notices TO maintenance_reader;
    END IF;
END;
$$;
