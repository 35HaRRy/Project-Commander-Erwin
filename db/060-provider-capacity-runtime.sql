-- A fresh provider receipt is distinct from an explicitly reliable local counter.
ALTER TABLE provider_capacity_policies ADD COLUMN reliable_local_usage boolean NOT NULL DEFAULT false;
UPDATE provider_capacity_policies SET reliable_local_usage = true WHERE quota_source = 'token-estimate';
ALTER TABLE provider_capacity_notifications DROP CONSTRAINT provider_capacity_notifications_event_type_check;
ALTER TABLE provider_capacity_notifications ADD CONSTRAINT provider_capacity_notifications_event_type_check
 CHECK (event_type IN ('five-hour-window-full','provider-limit-error','interactive-reserve-reached','weekly-pace-exceeded','fallback-selected','waiting-for-reset','pace-decision-recorded','pace-reset','quota-reading-unavailable'));

-- Paid account-level opt-in alone never authorizes a Task's extra spend. Exact account,
-- model, run and explicit additional-cost ceiling are approved by a fresh human session.
CREATE TABLE task_paid_api_consents (
 consent_id uuid PRIMARY KEY,
 jira_key text NOT NULL,
 run integer NOT NULL CHECK (run > 0),
 adapter text NOT NULL,
 model text NOT NULL,
 account_id uuid NOT NULL REFERENCES subscription_accounts(account_id),
 connection_revision uuid NOT NULL,
 validation_id uuid NOT NULL,
 approved_additional_cost_micros bigint NOT NULL CHECK (approved_additional_cost_micros > 0),
 granted_by text NOT NULL,
 granted_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (jira_key, run, adapter, model, account_id, connection_revision, validation_id)
);
GRANT SELECT ON task_paid_api_consents TO event_writer, event_reader;
GRANT SELECT (validation_id, account_id, status) ON subscription_account_validations TO event_writer;
GRANT SELECT, INSERT ON task_paid_api_consents TO control_writer;
ALTER TABLE provider_capacity_steps ADD COLUMN native_call_id uuid UNIQUE;
ALTER TABLE provider_capacity_steps ADD COLUMN native_account_id uuid REFERENCES subscription_accounts(account_id);
ALTER TABLE provider_capacity_steps ADD COLUMN hold_reason text;
ALTER TABLE provider_capacity_steps ADD COLUMN retry_after timestamptz(3);
ALTER TABLE provider_capacity_steps ADD COLUMN paid_consent_id uuid REFERENCES task_paid_api_consents(consent_id);
ALTER TABLE provider_capacity_steps ADD COLUMN estimated_additional_cost_micros bigint CHECK (estimated_additional_cost_micros > 0);
ALTER TABLE provider_capacity_steps ADD CONSTRAINT native_paid_consent_bound CHECK (
 native_call_id IS NULL OR lifecycle_status = 'blocked' OR billing_choice <> 'paid-api' OR (paid_consent_id IS NOT NULL AND estimated_additional_cost_micros IS NOT NULL)
);

-- A denied gate never becomes fabricated model usage. Record the actual pre-dispatch
-- rejection so budget settlement releases unused reservation even if no capacity policy exists.
CREATE TABLE model_call_admission_denials (
 call_id uuid PRIMARY KEY,
 reservation_id text NOT NULL REFERENCES step_budget_reservations(reservation_id),
 execution_id text NOT NULL,
 activity_id text NOT NULL,
 role text NOT NULL CHECK (role IN ('planner','implementer','reviewer','test-writer')),
 reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 64),
 recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX model_call_admission_denials_reservation ON model_call_admission_denials(reservation_id);
GRANT SELECT,INSERT ON model_call_admission_denials TO event_writer;
GRANT SELECT ON model_call_admission_denials TO event_reader,control_writer;
