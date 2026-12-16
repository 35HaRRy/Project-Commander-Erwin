CREATE TABLE post_merge_runs (
  jira_key text NOT NULL,
  run integer NOT NULL CHECK (run >= 1),
  workflow_id text NOT NULL,
  execution_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('recording', 'waiting-deploy', 'summarized', 'closing', 'closed', 'failed')),
  merge_event jsonb NOT NULL CHECK (jsonb_typeof(merge_event) = 'object'),
  deployment jsonb NOT NULL CHECK (jsonb_typeof(deployment) = 'object'),
  metrics jsonb NOT NULL CHECK (jsonb_typeof(metrics) = 'object'),
  documentation_changes jsonb NOT NULL CHECK (jsonb_typeof(documentation_changes) = 'array'),
  retro_proposals jsonb NOT NULL CHECK (jsonb_typeof(retro_proposals) = 'array'),
  links jsonb NOT NULL CHECK (jsonb_typeof(links) = 'object'),
  summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 30000),
  report_sha256 text NOT NULL CHECK (report_sha256 ~ '^[0-9a-f]{64}$'),
  jira_sync jsonb NOT NULL CHECK (jsonb_typeof(jira_sync) = 'object'),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 10000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (jira_key, run)
);

CREATE UNIQUE INDEX post_merge_event_once ON post_merge_runs ((merge_event->>'eventId'));

GRANT SELECT, INSERT ON post_merge_runs TO event_writer;
GRANT UPDATE (status, merge_event, deployment, metrics, documentation_changes, retro_proposals, links, summary, report_sha256, jira_sync, detail, updated_at) ON post_merge_runs TO event_writer;
GRANT SELECT ON post_merge_runs TO control_writer;
