CREATE TABLE human_decisions (
    jira_key text NOT NULL,
    run integer NOT NULL CHECK (run > 0),
    execution_id uuid NOT NULL,
    gate text NOT NULL,
    revision text NOT NULL,
    actor text NOT NULL,
    action text NOT NULL CHECK (action IN ('approve', 'reject', 'grill', 'start-as-is')),
    reason text CHECK ((action = 'reject' AND reason IS NOT NULL AND length(reason) BETWEEN 1 AND 500)
                    OR (action <> 'reject' AND reason IS NULL)),
    decided_at timestamptz(3) NOT NULL,
    PRIMARY KEY (execution_id, gate, revision)
);

GRANT SELECT, INSERT ON human_decisions TO event_writer;
GRANT SELECT ON human_decisions TO event_reader;
