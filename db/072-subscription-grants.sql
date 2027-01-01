-- Legacy accounts carry no ownership evidence: grant nothing until re-onboarded.
ALTER TABLE subscription_accounts ADD COLUMN IF NOT EXISTS owner_user_id text REFERENCES auth_users(user_id) ON DELETE SET NULL;
ALTER TABLE subscription_accounts ADD COLUMN IF NOT EXISTS project_access_mode text NOT NULL DEFAULT 'selected-projects' CHECK (project_access_mode IN ('selected-projects','all-my-projects','no-project-access'));
ALTER TABLE subscription_accounts ADD COLUMN IF NOT EXISTS project_access_keys text[] NOT NULL DEFAULT '{}' CHECK (cardinality(project_access_keys) <= 1000 AND array_position(project_access_keys,NULL) IS NULL);
-- Maintenance may use this boolean, never the personal owner ID or connection configuration.
CREATE OR REPLACE FUNCTION subscription_account_owned(target_account uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS (SELECT 1 FROM public.subscription_accounts a JOIN public.auth_users u ON u.user_id=a.owner_user_id WHERE a.account_id=target_account AND u.status='active')
$$;
REVOKE ALL ON FUNCTION subscription_account_owned(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION subscription_account_owned(uuid) TO control_writer,event_writer,event_reader,maintenance_writer;
CREATE OR REPLACE FUNCTION subscription_project_granted(target_account uuid, target_project text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS (SELECT 1 FROM public.subscription_accounts a JOIN public.auth_users u ON u.user_id=a.owner_user_id
   WHERE a.account_id=target_account AND u.status='active' AND target_project ~ '^[A-Z][A-Z0-9_]{0,39}$'
   AND (u.global_role IS NOT NULL OR EXISTS (SELECT 1 FROM public.auth_project_roles r WHERE r.user_id=u.user_id AND r.project_key=target_project))
   AND (a.project_access_mode='all-my-projects' OR (a.project_access_mode='selected-projects' AND target_project=ANY(a.project_access_keys))))
$$;
REVOKE ALL ON FUNCTION subscription_project_granted(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION subscription_project_granted(uuid,text) TO control_writer,event_writer,event_reader,maintenance_writer;
CREATE OR REPLACE FUNCTION subscription_project_authorized(target_account uuid,target_project text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS (SELECT 1 FROM public.subscription_accounts a WHERE a.account_id=target_account AND a.connection_state='available' AND a.validation_status='available' AND public.subscription_project_granted(target_account,target_project))
$$;
REVOKE ALL ON FUNCTION subscription_project_authorized(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION subscription_project_authorized(uuid,text) TO control_writer,event_writer,event_reader,maintenance_writer,maintenance_reader;

-- A global default must be usable in any Project, not merely owned or granted for one Project.
CREATE OR REPLACE FUNCTION subscription_global_project_granted(target_account uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS (SELECT 1 FROM public.subscription_accounts a JOIN public.auth_users u ON u.user_id=a.owner_user_id
 WHERE a.account_id=target_account AND u.status='active' AND u.global_role IS NOT NULL AND a.project_access_mode='all-my-projects'
 AND a.connection_state='available' AND a.validation_status='available')
$$;
REVOKE ALL ON FUNCTION subscription_global_project_granted(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION subscription_global_project_granted(uuid) TO control_writer,event_writer,event_reader,maintenance_writer,maintenance_reader;

CREATE OR REPLACE FUNCTION effective_review_billing_account(changed_project text, wanted_role text)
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
          AND public.subscription_project_authorized(account.account_id,changed_project)
        ORDER BY decision.default_rank, decision.decision_key, account.account_alias COLLATE "und-x-icu"
        LIMIT 1
    )
    SELECT configured.assignment ->> 'agent', configured.assignment ->> 'accountAlias' FROM configured
    UNION ALL SELECT provider, default_account.account_alias FROM default_account WHERE NOT EXISTS (SELECT 1 FROM configured);
$$;

CREATE OR REPLACE FUNCTION expire_restored_review_consents(restored_provider text, changed_project text) RETURNS void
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
              AND public.subscription_project_authorized(account.account_id,consent.project_key)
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

DROP TRIGGER subscription_accounts_restore_review_separation ON subscription_accounts;
CREATE TRIGGER subscription_accounts_restore_review_separation
 AFTER INSERT OR UPDATE OF connection_state,validation_status,capabilities,validation_sample,billing,project_access_mode,project_access_keys,owner_user_id ON subscription_accounts
 FOR EACH ROW EXECUTE FUNCTION expire_review_consent_on_account();

CREATE TABLE project_subscription_priority (
  project_key text PRIMARY KEY CHECK (project_key ~ '^[A-Z][A-Z0-9_]{0,39}$'),
  ordered_accounts uuid[] NOT NULL DEFAULT '{}' CHECK(cardinality(ordered_accounts)<=100 AND array_position(ordered_accounts,NULL) IS NULL),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT SELECT ON project_subscription_priority TO event_writer,event_reader,control_writer;
GRANT INSERT,UPDATE ON project_subscription_priority TO control_writer;
-- Non-selected modes must never retain a hidden Project selection.
ALTER TABLE subscription_accounts ADD CONSTRAINT subscription_access_selection_consistent
 CHECK (project_access_mode='selected-projects' OR cardinality(project_access_keys)=0);

-- Preserve credential directory ownership after account removal; disconnect is not provider logout,
-- and removing a record must not silently reassign a still-present local provider session.
CREATE TABLE subscription_credential_allocations (
  credential_home text PRIMARY KEY CHECK (length(credential_home) BETWEEN 2 AND 2000 AND left(credential_home,1)='/'),
  owner_user_id text REFERENCES auth_users(user_id) ON DELETE SET NULL,
  provider text CHECK (provider IS NULL OR provider IN ('claude-code','codex')),
  account_alias text CHECK (account_alias IS NULL OR length(account_alias) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (owner_user_id IS NULL OR (provider IS NOT NULL AND account_alias IS NOT NULL))
);
INSERT INTO subscription_credential_allocations(credential_home)
 SELECT DISTINCT connection_config->>'configHome' FROM subscription_accounts
 WHERE connection_config->>'configHome' LIKE '/_%'
 ON CONFLICT DO NOTHING;
GRANT SELECT,INSERT ON subscription_credential_allocations TO control_writer;

-- Legacy lexical locations may have referred to a different on-disk directory. Canonical
-- targets are quarantined independently of personal allocations, without transferring ownership.
CREATE TABLE subscription_legacy_credential_reservations (
  credential_home text PRIMARY KEY CHECK (length(credential_home) BETWEEN 2 AND 2000 AND left(credential_home,1)='/'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT SELECT,INSERT ON subscription_legacy_credential_reservations TO control_writer;
