DO $$
BEGIN
    CREATE ROLE event_writer LOGIN PASSWORD 'local-event-writer';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
    CREATE ROLE event_reader LOGIN PASSWORD 'local-event-reader';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE lead_events (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    workflow_id text NOT NULL,
    execution_id uuid NOT NULL,
    step_number smallint NOT NULL CHECK (step_number BETWEEN 1 AND 11),
    step text NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('started', 'succeeded', 'failed')),
    occurred_at timestamptz(3) NOT NULL,
    duration_ms integer,
    simulated boolean NOT NULL CHECK (simulated),
    detail text NOT NULL,
    CHECK ((outcome = 'started' AND duration_ms IS NULL)
        OR (outcome <> 'started' AND duration_ms IS NOT NULL AND duration_ms >= 0))
);

CREATE UNIQUE INDEX lead_event_once ON lead_events (jira_key, run, step_number, (outcome = 'started'));
GRANT SELECT, INSERT ON lead_events TO event_writer;
GRANT SELECT ON lead_events TO event_reader;
