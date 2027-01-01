-- Extend the existing append-only evidence, without rewriting historic decisions.
-- NULL metadata/channel denotes rows recorded by a previous worker.
ALTER TABLE human_decision_requests
  ADD COLUMN workflow_id text,
  ADD COLUMN reason text CHECK (length(reason) BETWEEN 1 AND 2000),
  ADD COLUMN evidence_url text CHECK (length(evidence_url) BETWEEN 1 AND 2000),
  ADD COLUMN actions text[] CHECK (
    cardinality(actions) BETWEEN 1 AND 4
    AND actions <@ ARRAY['approve', 'reject', 'grill', 'start-as-is']::text[]
  );

ALTER TABLE human_decisions
  ADD COLUMN channel text CHECK (channel IN ('slack', 'dashboard', 'api'));

CREATE INDEX human_decision_requests_queue_idx
  ON human_decision_requests (gate, jira_key, run, execution_id, requested_at DESC, decision_round DESC);
