-- Separate offline Test Lab metadata and immutable request audit. No execution transport.
CREATE TABLE test_lab_registrations (
  environment_id text PRIMARY KEY CHECK (environment_id ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  project_key text NOT NULL CHECK (project_key ~ '^[A-Z][A-Z0-9_]{0,39}$'),
  version integer NOT NULL CHECK (version > 0),
  profile text NOT NULL CHECK (profile = 'backup-alert-readiness-v1'),
  commit_sha text NOT NULL CHECK (commit_sha ~ '^[a-f0-9]{40}$'),
  issue integer NOT NULL CHECK (issue > 0),
  pr integer NOT NULL CHECK (pr > 0),
  enabled boolean NOT NULL,
  UNIQUE (environment_id, project_key)
);
CREATE TABLE test_lab_run_requests (
  run_id text PRIMARY KEY CHECK (run_id ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  environment_id text NOT NULL,
  project_key text NOT NULL,
  binding jsonb NOT NULL CHECK (jsonb_typeof(binding) = 'object' AND binding->>'environmentId' = environment_id AND binding->>'projectKey' = project_key),
  revision integer NOT NULL CHECK (revision > 0),
  status text NOT NULL CHECK (status IN ('requested','approved','admitted','running','uncertain','stop-requested','passed','failed','cancelled')),
  cleanup text NOT NULL CHECK (cleanup IN ('not-started','unverified','stopped','failed')),
  created_at timestamptz(3) NOT NULL,
  updated_at timestamptz(3) NOT NULL,
  CHECK (status NOT IN ('passed','failed') OR cleanup = 'stopped'),
  CHECK (status <> 'cancelled' OR cleanup = 'not-started'),
  FOREIGN KEY (environment_id, project_key) REFERENCES test_lab_registrations(environment_id, project_key)
);
CREATE UNIQUE INDEX test_lab_one_reserved_environment ON test_lab_run_requests(environment_id) WHERE status NOT IN ('passed','failed','cancelled');
CREATE TABLE test_lab_lifecycle_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  environment_id text NOT NULL,
  project_key text NOT NULL,
  run_id text REFERENCES test_lab_run_requests(run_id),
  revision integer NOT NULL CHECK (revision > 0),
  event_type text NOT NULL CHECK (event_type IN ('register','disable','request','approve','admit','running','uncertain','stop','settle')),
  actor_user_id text NOT NULL CHECK (length(actor_user_id) BETWEEN 1 AND 200),
  recorded_at timestamptz(3) NOT NULL,
  binding jsonb NOT NULL,
  status text NOT NULL,
  cleanup text,
  FOREIGN KEY (environment_id,project_key) REFERENCES test_lab_registrations(environment_id,project_key)
);
GRANT SELECT,INSERT,UPDATE ON test_lab_registrations,test_lab_run_requests TO control_writer;
GRANT SELECT,INSERT ON test_lab_lifecycle_events TO control_writer;
GRANT USAGE ON SEQUENCE test_lab_lifecycle_events_event_id_seq TO control_writer;
