-- Exact account evidence for newly recorded host admission denials. Legacy rows
-- cannot authorize a substitute because their binding is not provable.
ALTER TABLE model_call_admission_denials ADD COLUMN adapter text;
ALTER TABLE model_call_admission_denials ADD COLUMN model text;
ALTER TABLE model_call_admission_denials ADD COLUMN account_id uuid REFERENCES subscription_accounts(account_id);
ALTER TABLE model_call_admission_denials ADD COLUMN connection_revision uuid;
ALTER TABLE model_call_admission_denials ADD COLUMN validation_id uuid;
-- Owner-selected ordered subscription-only alternatives. Revision 0 is implicit
-- controlled fallback with no configured candidate; automatic never defaults on.
CREATE TABLE provider_fallback_settings_versions (
 revision integer PRIMARY KEY CHECK(revision>=0),
 mode text NOT NULL CHECK(mode IN ('new-run','controlled','automatic')),
 candidates jsonb NOT NULL CHECK(jsonb_typeof(candidates)='array' AND jsonb_array_length(candidates)<=12),
 actor text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO provider_fallback_settings_versions(revision,mode,candidates,actor) VALUES(0,'controlled','[]','system-default');
GRANT SELECT ON provider_fallback_settings_versions TO event_reader,event_writer,control_writer;
GRANT INSERT ON provider_fallback_settings_versions TO control_writer;
-- Immutable exact candidate proposal and binding revision. Never mutate the original Run pin.
CREATE TABLE run_provider_fallback_requests (
 denial_call_id uuid PRIMARY KEY REFERENCES model_call_admission_denials(call_id),
 jira_key text NOT NULL,
 run integer NOT NULL,
 execution_id text NOT NULL,
 role text NOT NULL CHECK(role IN ('planner','implementer')),
 settings_revision integer NOT NULL REFERENCES provider_fallback_settings_versions(revision),
 mode text NOT NULL CHECK(mode IN ('controlled','automatic')),
 candidate jsonb NOT NULL CHECK(jsonb_typeof(candidate)='object'),
 account_id uuid NOT NULL REFERENCES subscription_accounts(account_id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY (jira_key,run,role) REFERENCES run_agent_assignment_pins(jira_key,run,role)
);
CREATE TABLE run_provider_fallback_bindings (
 jira_key text NOT NULL,
 run integer NOT NULL,
 role text NOT NULL CHECK(role IN ('planner','implementer')),
 denial_call_id uuid NOT NULL UNIQUE REFERENCES run_provider_fallback_requests(denial_call_id),
 execution_id text NOT NULL,
 agent text NOT NULL,
 model text NOT NULL,
 model_provider text NOT NULL,
 account_alias text NOT NULL,
 account_id uuid NOT NULL REFERENCES subscription_accounts(account_id),
 connection_revision uuid NOT NULL,
 validation_id uuid NOT NULL,
 settings_revision integer NOT NULL REFERENCES provider_fallback_settings_versions(revision),
 actor text NOT NULL,
 bound_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(jira_key,run,role),
 FOREIGN KEY(jira_key,run,role) REFERENCES run_agent_assignment_pins(jira_key,run,role)
);
GRANT SELECT,INSERT ON run_provider_fallback_requests,run_provider_fallback_bindings TO event_writer;
GRANT SELECT ON run_provider_fallback_requests,run_provider_fallback_bindings TO event_reader,control_writer;
CREATE VIEW effective_run_agent_assignment_pins AS
 SELECT p.jira_key,p.run,p.role,COALESCE(f.agent,p.agent) AS agent,COALESCE(f.model,p.model) AS model,
 COALESCE(f.account_alias,p.account_alias) AS account_alias,COALESCE(f.model_provider,p.model_provider) AS model_provider,
 p.source,p.source_version_id,p.assignment,p.validation,p.pinned_at,
 f.account_id AS fallback_account_id,f.connection_revision AS fallback_connection_revision,f.validation_id AS fallback_validation_id,
 f.execution_id AS fallback_execution_id,f.denial_call_id AS fallback_revision
 FROM run_agent_assignment_pins p LEFT JOIN run_provider_fallback_bindings f USING(jira_key,run,role);
GRANT SELECT ON effective_run_agent_assignment_pins TO event_reader,event_writer,control_writer;
-- Expose only a yes/no current-role check to the worker, not authentication rows.
CREATE FUNCTION can_apply_provider_fallback(p_actor text,p_project text,p_global boolean) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM public.auth_users u WHERE u.email=p_actor AND u.status='active' AND
 (u.global_role IN ('admin','owner') OR (NOT p_global AND (u.global_role='operator' OR EXISTS(SELECT 1 FROM public.auth_project_roles r WHERE r.user_id=u.user_id AND r.project_key=p_project AND r.role IN ('operator','admin','owner'))))))
$$;
REVOKE ALL ON FUNCTION can_apply_provider_fallback(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION can_apply_provider_fallback(text,text,boolean) TO event_writer;

-- The durable scheduler runs under the isolated maintenance_writer role, not
-- control_writer. Give its read-only eligibility queries only their required
-- account evidence (never connection_config or validation report). Receipt and
-- rollover updates may change counters and pace state, not billing, reserve
-- policy, consent, account bindings or admission reservations.
GRANT SELECT ON provider_capacity_policies, provider_routing_models, provider_routing_health,
  agent_assignment_decision_options, run_policy_pins TO maintenance_writer;
GRANT SELECT (account_id, provider, account_alias, connection_state, connection_revision,
  validation_status, validation_id, billing, capabilities, validation_sample) ON subscription_accounts TO maintenance_writer;
GRANT SELECT (account_id, validation_id, status) ON subscription_account_validations TO maintenance_writer;
GRANT UPDATE (quota_source, five_hour_limit_tokens, five_hour_used_tokens,
  five_hour_window_started_at, five_hour_reset_at, five_hour_full_until,
  weekly_limit_tokens, weekly_used_tokens, week_started_at, weekly_reset_at, weekly_full_until,
  pace_status, active_pace_decision, pace_decision_actor, pace_decision_reason, pace_decided_at,
  last_reading_at, updated_at) ON provider_capacity_policies TO maintenance_writer;
GRANT SELECT, INSERT ON provider_capacity_notifications TO maintenance_writer;
GRANT INSERT ON provider_pace_resets TO maintenance_writer;
GRANT SELECT (provider, next_week_started_at) ON provider_pace_resets TO maintenance_writer;
