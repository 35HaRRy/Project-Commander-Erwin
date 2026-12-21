CREATE TABLE IF NOT EXISTS retro_runs (
  jira_key text NOT NULL,
  run integer NOT NULL CHECK (run >= 1),
  project_key text NOT NULL CHECK (project_key ~ '^[A-Z][A-Z0-9_]{1,19}$'),
  workflow_id text NOT NULL,
  execution_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  proposal_count integer NOT NULL DEFAULT 0 CHECK (proposal_count >= 0),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 10000),
  last_error text,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (jira_key, run)
);

CREATE TABLE IF NOT EXISTS memory_proposal_events (
  event_id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  jira_key text NOT NULL,
  run integer NOT NULL CHECK (run >= 1),
  workflow_id text NOT NULL,
  execution_id uuid NOT NULL,
  proposal_fingerprint text NOT NULL CHECK (proposal_fingerprint ~ '^[0-9a-f]{64}$'),
  proposal_kind text NOT NULL CHECK (proposal_kind IN ('memory', 'skill', 'invalidation')),
  memory_type text NOT NULL CHECK (memory_type IN ('semantic', 'procedural')),
  scope text NOT NULL CHECK (scope IN ('project', 'global')),
  project_key text,
  target_path text NOT NULL CHECK (length(target_path) BETWEEN 1 AND 300),
  category text NOT NULL CHECK (category IN (
    'observed-error', 'review-finding', 'repeated-work', 'operator-correction', 'invalidation'
  )),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  lesson text NOT NULL CHECK (length(lesson) BETWEEN 1 AND 4000),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) > 0),
  source_kind text NOT NULL CHECK (source_kind IN ('code', 'test-result', 'user', 'review', 'workflow-event')),
  invalidates_entry_id text,
  written_by text NOT NULL CHECK (written_by = 'code'),
  occurred_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (scope = 'project' AND project_key IS NOT NULL AND project_key ~ '^[A-Z][A-Z0-9_]{1,19}$')
    OR (scope = 'global' AND project_key IS NULL)
  ),
  CHECK (
    proposal_kind <> 'invalidation'
    OR (
      invalidates_entry_id IS NOT NULL
      AND length(trim(invalidates_entry_id)) > 0
      AND source_kind IN ('code', 'test-result', 'user')
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS memory_proposal_event_once
  ON memory_proposal_events (jira_key, run, proposal_fingerprint);

CREATE INDEX IF NOT EXISTS memory_proposal_events_project_idx
  ON memory_proposal_events (project_key, occurred_at DESC);

GRANT SELECT, INSERT, UPDATE ON retro_runs TO event_writer;
GRANT SELECT, INSERT, UPDATE ON retro_runs TO control_writer;
GRANT SELECT ON retro_runs TO event_reader;

GRANT SELECT, INSERT ON memory_proposal_events TO event_writer;
GRANT SELECT, INSERT ON memory_proposal_events TO control_writer;
GRANT SELECT ON memory_proposal_events TO event_reader;
