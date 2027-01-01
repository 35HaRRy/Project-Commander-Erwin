-- Only nonsecret, validated configuration overlays; append-only, never alter
-- existing account ceilings, permissions, scheduler holds or Run evidence.
CREATE TABLE IF NOT EXISTS apps_policy_versions (
  revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scope_key text NOT NULL CHECK (scope_key = '' OR scope_key ~ '^[A-Z][A-Z0-9_]{0,39}$'),
  policy jsonb NOT NULL CHECK (jsonb_typeof(policy) = 'object'
    AND policy - ARRAY['monthlyBudgetMicros','taskBudgetMicros','projectWip','maxChildren','childConcurrency','priorityFloor','conflictPolicy']::text[] = '{}'::jsonb),
  CHECK (CASE WHEN NOT policy ? 'conflictPolicy' THEN true WHEN jsonb_typeof(policy->'conflictPolicy') = 'string' THEN policy->>'conflictPolicy' IN ('file-module','serialize-project') ELSE false END),
  CHECK (CASE WHEN NOT policy ? 'monthlyBudgetMicros' THEN true WHEN jsonb_typeof(policy->'monthlyBudgetMicros') = 'number' THEN (policy->>'monthlyBudgetMicros')::numeric BETWEEN 0 AND 1000000000000000 AND trunc((policy->>'monthlyBudgetMicros')::numeric) = (policy->>'monthlyBudgetMicros')::numeric ELSE false END),
  CHECK (CASE WHEN NOT policy ? 'taskBudgetMicros' THEN true WHEN jsonb_typeof(policy->'taskBudgetMicros') = 'number' THEN (policy->>'taskBudgetMicros')::numeric BETWEEN 0 AND 1000000000000000 AND trunc((policy->>'taskBudgetMicros')::numeric) = (policy->>'taskBudgetMicros')::numeric ELSE false END),
  CHECK (CASE WHEN NOT policy ? 'projectWip' THEN true WHEN jsonb_typeof(policy->'projectWip') = 'number' THEN (policy->>'projectWip')::numeric BETWEEN 0 AND 1000 AND trunc((policy->>'projectWip')::numeric) = (policy->>'projectWip')::numeric ELSE false END),
  CHECK (CASE WHEN NOT policy ? 'maxChildren' THEN true WHEN jsonb_typeof(policy->'maxChildren') = 'number' THEN (policy->>'maxChildren')::numeric BETWEEN 0 AND 100 AND trunc((policy->>'maxChildren')::numeric) = (policy->>'maxChildren')::numeric ELSE false END),
  CHECK (CASE WHEN NOT policy ? 'childConcurrency' THEN true WHEN jsonb_typeof(policy->'childConcurrency') = 'number' THEN (policy->>'childConcurrency')::numeric BETWEEN 0 AND 100 AND trunc((policy->>'childConcurrency')::numeric) = (policy->>'childConcurrency')::numeric ELSE false END),
  CHECK (CASE WHEN NOT policy ? 'priorityFloor' THEN true WHEN jsonb_typeof(policy->'priorityFloor') = 'number' THEN (policy->>'priorityFloor')::numeric BETWEEN 0 AND 4 AND trunc((policy->>'priorityFloor')::numeric) = (policy->>'priorityFloor')::numeric ELSE false END),
  actor text NOT NULL CHECK (length(actor) BETWEEN 1 AND 500),
  restored_from bigint REFERENCES apps_policy_versions(revision),
  operation text NOT NULL CHECK (operation IN ('change','restore-version','restore-defaults')),
  CHECK ((operation = 'restore-version') = (restored_from IS NOT NULL)),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS apps_policy_versions_scope_revision ON apps_policy_versions(scope_key, revision DESC);
GRANT SELECT ON apps_policy_versions TO event_reader, event_writer, control_writer, maintenance_writer;
GRANT INSERT ON apps_policy_versions TO control_writer;
GRANT USAGE, SELECT ON SEQUENCE apps_policy_versions_revision_seq TO control_writer;
