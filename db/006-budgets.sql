CREATE TABLE budget_accounts (
    account_id text PRIMARY KEY,
    scope text NOT NULL CHECK (scope IN ('global', 'project', 'task')),
    parent_account_id text REFERENCES budget_accounts (account_id),
    ceiling_micros bigint NOT NULL CHECK (ceiling_micros >= 0),
    reserved_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
    spent_micros bigint NOT NULL DEFAULT 0 CHECK (spent_micros >= 0),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE task_budget_decisions (
    decision_id text PRIMARY KEY,
    task_account_id text NOT NULL REFERENCES budget_accounts (account_id),
    jira_key text NOT NULL,
    run integer CHECK (run IS NULL OR run > 0),
    step_number smallint CHECK (step_number IS NULL OR step_number BETWEEN 1 AND 11),
    actor text NOT NULL,
    action text NOT NULL CHECK (action IN ('approve-increase', 'refuse-increase')),
    increase_micros bigint NOT NULL CHECK (increase_micros > 0),
    reason text,
    decided_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE step_budget_reservations (
    reservation_id text PRIMARY KEY,
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    step_number smallint NOT NULL CHECK (step_number BETWEEN 1 AND 11),
    step text NOT NULL,
    task_account_id text NOT NULL REFERENCES budget_accounts (account_id),
    estimated_cost_micros bigint NOT NULL CHECK (estimated_cost_micros >= 0),
    reserved_cost_micros bigint NOT NULL CHECK (reserved_cost_micros >= estimated_cost_micros),
    actual_cost_micros bigint CHECK (actual_cost_micros IS NULL OR actual_cost_micros >= 0),
    status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'settled')),
    terminal_outcome text CHECK (terminal_outcome IS NULL OR terminal_outcome IN ('succeeded', 'failed')),
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    settled_at timestamptz(3),
    UNIQUE (jira_key, run, step_number),
    CHECK ((status = 'reserved' AND actual_cost_micros IS NULL AND terminal_outcome IS NULL AND settled_at IS NULL)
        OR (status = 'settled' AND actual_cost_micros IS NOT NULL AND terminal_outcome IS NOT NULL AND settled_at IS NOT NULL))
);

CREATE TABLE budget_events (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id text REFERENCES budget_accounts (account_id),
    reservation_id text REFERENCES step_budget_reservations (reservation_id),
    jira_key text,
    run integer CHECK (run IS NULL OR run > 0),
    step_number smallint CHECK (step_number IS NULL OR step_number BETWEEN 1 AND 11),
    event_type text NOT NULL CHECK (event_type IN (
        'reservation', 'settlement', 'release', 'warning', 'approval-required', 'parent-ceiling-blocked',
        'increase-approved', 'increase-refused'
    )),
    amount_micros bigint CHECK (amount_micros IS NULL OR amount_micros >= 0),
    detail jsonb NOT NULL,
    occurred_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX budget_events_run ON budget_events (jira_key, run, step_number);
CREATE INDEX step_budget_reservations_task ON step_budget_reservations (task_account_id, status);
CREATE INDEX task_budget_decisions_task ON task_budget_decisions (task_account_id);
CREATE INDEX task_budget_decisions_jira ON task_budget_decisions (jira_key, decided_at);

GRANT SELECT, INSERT, UPDATE (reserved_micros, spent_micros) ON budget_accounts TO event_writer;
GRANT SELECT ON budget_accounts TO event_reader;
GRANT SELECT, INSERT ON task_budget_decisions TO event_writer;
GRANT SELECT ON task_budget_decisions TO event_reader;
GRANT SELECT, INSERT, UPDATE (actual_cost_micros, status, terminal_outcome, settled_at) ON step_budget_reservations TO event_writer;
GRANT SELECT ON step_budget_reservations TO event_reader;
GRANT SELECT, INSERT ON budget_events TO event_writer;
GRANT SELECT ON budget_events TO event_reader;
