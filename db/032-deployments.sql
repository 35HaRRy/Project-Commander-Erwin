CREATE TABLE IF NOT EXISTS deployment_runs (
  jira_key text NOT NULL,
  run integer NOT NULL CHECK (run >= 1),
  workflow_id text NOT NULL,
  execution_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN (
    'skipped',
    'deploying',
    'deployed',
    'succeeded',
    'rollback-proposed',
    'rolling-back',
    'rolled-back',
    'rollback-failed',
    'intervention-required'
  )),
  deploy_required boolean NOT NULL,
  target text CHECK (target IS NULL OR (length(trim(target)) BETWEEN 1 AND 200)),
  merge_commit_sha text CHECK (merge_commit_sha IS NULL OR merge_commit_sha ~ '^[0-9a-fA-F]{40}$'),
  idempotency_key text CHECK (idempotency_key IS NULL OR (length(trim(idempotency_key)) BETWEEN 1 AND 300)),
  deployment jsonb CHECK (deployment IS NULL OR jsonb_typeof(deployment) = 'object'),
  smoke_check jsonb CHECK (smoke_check IS NULL OR jsonb_typeof(smoke_check) = 'object'),
  rollback_proposal jsonb CHECK (rollback_proposal IS NULL OR jsonb_typeof(rollback_proposal) = 'object'),
  rollback_decision jsonb CHECK (rollback_decision IS NULL OR jsonb_typeof(rollback_decision) = 'object'),
  rollback_execution jsonb CHECK (rollback_execution IS NULL OR jsonb_typeof(rollback_execution) = 'object'),
  recovery_check jsonb CHECK (recovery_check IS NULL OR jsonb_typeof(recovery_check) = 'object'),
  intervention_required boolean NOT NULL DEFAULT false,
  intervention_detail text CHECK (intervention_detail IS NULL OR length(intervention_detail) <= 4000),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 10000),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (jira_key, run)
);

CREATE UNIQUE INDEX IF NOT EXISTS deployment_runs_idempotency_key_once
  ON deployment_runs (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS deployment_runs_interventions_idx
  ON deployment_runs (updated_at DESC)
  WHERE intervention_required = true;

GRANT SELECT, INSERT, UPDATE ON deployment_runs TO event_writer;
GRANT SELECT, INSERT, UPDATE ON deployment_runs TO control_writer;
GRANT SELECT ON deployment_runs TO event_reader;
