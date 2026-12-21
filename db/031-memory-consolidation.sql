CREATE TABLE IF NOT EXISTS memory_consolidation_runs (
  consolidation_run_id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  serial_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('task-close', 'weekly')),
  scope_filter text CHECK (scope_filter IS NULL OR scope_filter IN ('project', 'global')),
  project_key text CHECK (project_key IS NULL OR project_key ~ '^[A-Z][A-Z0-9_]{1,19}$'),
  triggered_by_jira_key text,
  triggered_by_run integer CHECK (triggered_by_run IS NULL OR triggered_by_run >= 1),
  schedule_id text,
  status text NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  proposals_inspected integer NOT NULL DEFAULT 0 CHECK (proposals_inspected >= 0),
  deduplicated_count integer NOT NULL DEFAULT 0 CHECK (deduplicated_count >= 0),
  pr_batch_count integer NOT NULL DEFAULT 0 CHECK (pr_batch_count >= 0),
  conflict_count integer NOT NULL DEFAULT 0 CHECK (conflict_count >= 0),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 10000),
  last_error text,
  started_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz(3)
);

CREATE TABLE IF NOT EXISTS memory_entries (
  entry_id text NOT NULL PRIMARY KEY CHECK (length(entry_id) BETWEEN 1 AND 120),
  scope text NOT NULL CHECK (scope IN ('project', 'global')),
  project_key text,
  change_kind text NOT NULL CHECK (change_kind IN ('memory', 'rule', 'skill')),
  memory_type text NOT NULL CHECK (memory_type IN ('semantic', 'procedural')),
  topic_key text NOT NULL CHECK (length(topic_key) BETWEEN 1 AND 200),
  target_path text NOT NULL CHECK (length(target_path) BETWEEN 1 AND 300),
  status text NOT NULL CHECK (status IN ('active', 'superseded', 'invalidated')),
  current_version integer NOT NULL CHECK (current_version >= 1),
  current_revision_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  lesson text NOT NULL CHECK (length(lesson) BETWEEN 1 AND 4000),
  lesson_hash text NOT NULL CHECK (lesson_hash ~ '^[0-9a-f]{64}$'),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) > 0),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (scope = 'project' AND project_key IS NOT NULL AND project_key ~ '^[A-Z][A-Z0-9_]{1,19}$')
    OR (scope = 'global' AND project_key IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS memory_entries_active_topic_idx
  ON memory_entries (scope, COALESCE(project_key, ''), change_kind, topic_key)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS memory_entry_revisions (
  revision_id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  entry_id text NOT NULL REFERENCES memory_entries(entry_id),
  version integer NOT NULL CHECK (version >= 1),
  action text NOT NULL CHECK (action IN ('created', 'updated', 'invalidated', 'superseded')),
  scope text NOT NULL CHECK (scope IN ('project', 'global')),
  project_key text,
  change_kind text NOT NULL CHECK (change_kind IN ('memory', 'rule', 'skill')),
  memory_type text NOT NULL CHECK (memory_type IN ('semantic', 'procedural')),
  topic_key text NOT NULL CHECK (length(topic_key) BETWEEN 1 AND 200),
  target_path text NOT NULL CHECK (length(target_path) BETWEEN 1 AND 300),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  lesson text NOT NULL CHECK (length(lesson) BETWEEN 1 AND 4000),
  lesson_hash text NOT NULL CHECK (lesson_hash ~ '^[0-9a-f]{64}$'),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) > 0),
  source_proposal_event_ids jsonb NOT NULL CHECK (jsonb_typeof(source_proposal_event_ids) = 'array'),
  supersedes_revision_id uuid REFERENCES memory_entry_revisions(revision_id),
  invalidates_entry_id text,
  consolidation_run_id uuid REFERENCES memory_consolidation_runs(consolidation_run_id),
  pr_batch_id uuid,
  pr_url text,
  approved_by text NOT NULL CHECK (length(trim(approved_by)) > 0),
  approved_at timestamptz(3) NOT NULL,
  recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (entry_id, version)
);

CREATE INDEX IF NOT EXISTS memory_entry_revisions_entry_idx
  ON memory_entry_revisions (entry_id, version DESC);

CREATE TABLE IF NOT EXISTS memory_consolidation_pr_batches (
  batch_id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  consolidation_run_id uuid NOT NULL REFERENCES memory_consolidation_runs(consolidation_run_id),
  scope text NOT NULL CHECK (scope IN ('project', 'global')),
  project_key text,
  repository text NOT NULL CHECK (length(repository) BETWEEN 1 AND 300),
  branch_name text NOT NULL CHECK (length(branch_name) BETWEEN 1 AND 200),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  body text NOT NULL CHECK (length(body) <= 50000),
  status text NOT NULL CHECK (status IN ('pending-approval', 'approved', 'rejected')),
  pr_number integer CHECK (pr_number IS NULL OR pr_number >= 1),
  pr_url text,
  pr_head_sha text,
  approval_marker text NOT NULL CHECK (length(approval_marker) BETWEEN 1 AND 120),
  approval_artifact_path text NOT NULL CHECK (length(approval_artifact_path) BETWEEN 1 AND 300),
  approval_artifact_content text NOT NULL,
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
  rendered_files jsonb NOT NULL CHECK (jsonb_typeof(rendered_files) = 'array'),
  conflict_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(conflict_ids) = 'array'),
  approved_by text,
  approved_at timestamptz(3),
  approval_evidence jsonb,
  rejected_by text,
  rejected_at timestamptz(3),
  rejection_reason text,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (scope = 'project' AND project_key IS NOT NULL AND project_key ~ '^[A-Z][A-Z0-9_]{1,19}$')
    OR (scope = 'global' AND project_key IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS memory_consolidation_conflicts (
  conflict_id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  consolidation_run_id uuid NOT NULL REFERENCES memory_consolidation_runs(consolidation_run_id),
  scope text NOT NULL CHECK (scope IN ('project', 'global')),
  project_key text,
  change_kind text NOT NULL CHECK (change_kind IN ('memory', 'rule', 'skill')),
  memory_type text NOT NULL CHECK (memory_type IN ('semantic', 'procedural')),
  topic_key text NOT NULL CHECK (length(topic_key) BETWEEN 1 AND 200),
  target_path text NOT NULL CHECK (length(target_path) BETWEEN 1 AND 300),
  conflict_kind text NOT NULL CHECK (conflict_kind IN (
    'proposal-vs-proposal', 'proposal-vs-active', 'conflicting-invalidation'
  )),
  status text NOT NULL CHECK (status IN ('open', 'resolved')),
  existing_entry_id text,
  existing_revision_id uuid,
  existing_lesson text,
  competing_proposals jsonb NOT NULL CHECK (jsonb_typeof(competing_proposals) = 'array' AND jsonb_array_length(competing_proposals) > 0),
  pr_batch_id uuid REFERENCES memory_consolidation_pr_batches(batch_id),
  resolution text CHECK (resolution IS NULL OR resolution IN ('keep-existing', 'accept-proposal', 'merge-custom', 'reject-all')),
  winning_proposal_event_id uuid,
  custom_lesson text,
  resolution_note text,
  resolved_by text,
  resolved_at timestamptz(3),
  resolution_pr_batch_id uuid REFERENCES memory_consolidation_pr_batches(batch_id),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (scope = 'project' AND project_key IS NOT NULL AND project_key ~ '^[A-Z][A-Z0-9_]{1,19}$')
    OR (scope = 'global' AND project_key IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS memory_proposal_consolidation_links (
  proposal_event_id uuid NOT NULL PRIMARY KEY REFERENCES memory_proposal_events(event_id),
  consolidation_run_id uuid NOT NULL REFERENCES memory_consolidation_runs(consolidation_run_id),
  disposition text NOT NULL CHECK (disposition IN ('batched', 'deduplicated', 'deduplicated-active', 'conflicted')),
  pr_batch_id uuid REFERENCES memory_consolidation_pr_batches(batch_id),
  conflict_id uuid REFERENCES memory_consolidation_conflicts(conflict_id),
  existing_entry_id text,
  recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS run_memory_context_pins (
  jira_key text NOT NULL,
  run integer NOT NULL CHECK (run >= 1),
  project_key text NOT NULL CHECK (project_key ~ '^[A-Z][A-Z0-9_]{1,19}$'),
  workflow_id text NOT NULL,
  execution_id uuid NOT NULL,
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  effective_entries jsonb NOT NULL CHECK (jsonb_typeof(effective_entries) = 'array'),
  overridden_global_entries jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(overridden_global_entries) = 'array'),
  pinned_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (jira_key, run)
);

GRANT SELECT, INSERT, UPDATE ON memory_consolidation_runs TO event_writer;
GRANT SELECT, INSERT, UPDATE ON memory_consolidation_runs TO control_writer;
GRANT SELECT ON memory_consolidation_runs TO event_reader;

GRANT SELECT, INSERT, UPDATE ON memory_entries TO event_writer;
GRANT SELECT, INSERT, UPDATE ON memory_entries TO control_writer;
GRANT SELECT ON memory_entries TO event_reader;

GRANT SELECT, INSERT ON memory_entry_revisions TO event_writer;
GRANT SELECT, INSERT ON memory_entry_revisions TO control_writer;
GRANT SELECT ON memory_entry_revisions TO event_reader;

GRANT SELECT, INSERT, UPDATE ON memory_consolidation_pr_batches TO event_writer;
GRANT SELECT, INSERT, UPDATE ON memory_consolidation_pr_batches TO control_writer;
GRANT SELECT ON memory_consolidation_pr_batches TO event_reader;

GRANT SELECT, INSERT, UPDATE ON memory_consolidation_conflicts TO event_writer;
GRANT SELECT, INSERT, UPDATE ON memory_consolidation_conflicts TO control_writer;
GRANT SELECT ON memory_consolidation_conflicts TO event_reader;

GRANT SELECT, INSERT, UPDATE ON memory_proposal_consolidation_links TO event_writer;
GRANT SELECT, INSERT, UPDATE ON memory_proposal_consolidation_links TO control_writer;
GRANT SELECT ON memory_proposal_consolidation_links TO event_reader;

GRANT SELECT, INSERT ON run_memory_context_pins TO event_writer;
GRANT SELECT, INSERT ON run_memory_context_pins TO control_writer;
GRANT SELECT ON run_memory_context_pins TO event_reader;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_writer') THEN
    GRANT SELECT ON memory_proposal_events TO maintenance_writer;
    GRANT SELECT, INSERT, UPDATE ON memory_consolidation_runs TO maintenance_writer;
    GRANT SELECT, INSERT, UPDATE ON memory_entries TO maintenance_writer;
    GRANT SELECT, INSERT ON memory_entry_revisions TO maintenance_writer;
    GRANT SELECT, INSERT, UPDATE ON memory_consolidation_pr_batches TO maintenance_writer;
    GRANT SELECT, INSERT, UPDATE ON memory_consolidation_conflicts TO maintenance_writer;
    GRANT SELECT, INSERT, UPDATE ON memory_proposal_consolidation_links TO maintenance_writer;
    GRANT SELECT, INSERT ON run_memory_context_pins TO maintenance_writer;
    IF to_regclass('public.project_lifecycle') IS NOT NULL THEN
      GRANT SELECT ON project_lifecycle TO maintenance_writer;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maintenance_reader') THEN
    GRANT SELECT ON memory_proposal_events TO maintenance_reader;
    GRANT SELECT ON memory_consolidation_runs TO maintenance_reader;
    GRANT SELECT ON memory_entries TO maintenance_reader;
    GRANT SELECT ON memory_entry_revisions TO maintenance_reader;
    GRANT SELECT ON memory_consolidation_pr_batches TO maintenance_reader;
    GRANT SELECT ON memory_consolidation_conflicts TO maintenance_reader;
    GRANT SELECT ON memory_proposal_consolidation_links TO maintenance_reader;
    GRANT SELECT ON run_memory_context_pins TO maintenance_reader;
  END IF;
END
$$;
