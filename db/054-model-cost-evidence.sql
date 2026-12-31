-- Capture accounting evidence independently of best-effort telemetry.
ALTER TABLE step_budget_reservations
  ADD COLUMN supplemental_cost_micros bigint NOT NULL DEFAULT 0 CHECK (supplemental_cost_micros >= 0),
  ADD COLUMN additional_paid_micros bigint CHECK (additional_paid_micros >= 0),
  ADD COLUMN cost_source text CHECK (cost_source IN ('reservation', 'local-estimate', 'actual-tokens', 'provider-cost', 'legacy')),
  ADD COLUMN settled_period text CHECK (settled_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');

UPDATE step_budget_reservations SET cost_source = 'legacy'
WHERE status = 'settled';

CREATE TABLE model_call_costs (
  call_id uuid PRIMARY KEY,
  reservation_id text NOT NULL REFERENCES step_budget_reservations(reservation_id),
  execution_id text NOT NULL,
  activity_id text NOT NULL,
  activity_step_number smallint NOT NULL DEFAULT 1 CHECK (activity_step_number BETWEEN 1 AND 11),
  model text,
  adapter text,
  input_rate bigint CHECK (input_rate >= 0),
  output_rate bigint CHECK (output_rate >= 0),
  billing_mode text NOT NULL CHECK (billing_mode IN ('subscription', 'api')),
  role text NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer', 'test-writer')),
  cost_source text NOT NULL DEFAULT 'reservation' CHECK (cost_source IN ('reservation', 'local-estimate', 'actual-tokens', 'provider-cost')),
  cost_micros bigint NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  input_tokens bigint CHECK (input_tokens >= 0),
  output_tokens bigint CHECK (output_tokens >= 0),
  duration_ms bigint CHECK (duration_ms >= 0),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz
);
CREATE INDEX model_call_costs_reservation ON model_call_costs(reservation_id);
GRANT SELECT, INSERT ON model_call_costs TO event_writer;
GRANT UPDATE (cost_source, cost_micros, input_tokens, output_tokens, duration_ms, finished_at) ON model_call_costs TO event_writer, control_writer;
GRANT SELECT ON model_call_costs TO control_writer, event_reader;
GRANT UPDATE (cost_source, settled_period, additional_paid_micros, supplemental_cost_micros) ON step_budget_reservations TO event_writer, control_writer;
GRANT UPDATE (spent_micros, subscription_spent_micros, api_spent_micros, peak_committed_micros) ON budget_period_usage_snapshots TO event_writer, control_writer;
ALTER TABLE budget_events DROP CONSTRAINT budget_events_event_type_check;
ALTER TABLE budget_events ADD CONSTRAINT budget_events_event_type_check CHECK (event_type IN (
  'reservation', 'settlement', 'release', 'warning', 'approval-required', 'parent-ceiling-blocked',
  'step-ceiling-blocked', 'buffer-blocked', 'increase-approved', 'increase-refused', 'monthly-reset',
  'account-configured', 'reconciliation'
));
ALTER TABLE run_recovery_checkpoints ADD COLUMN budget_hold jsonb CHECK (budget_hold IS NULL OR jsonb_typeof(budget_hold) = 'object');
