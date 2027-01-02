-- Dashboard only sees bounded, non-sensitive job evidence, never legacy paths,
-- per-table contents, keys, raw error strings or restore credentials.
CREATE VIEW maintenance_backup_assurance AS
SELECT backup_id, workflow_id, status, started_at, completed_at,
  details->>'format' AS format,
  CASE WHEN details->'storage'->>'local' = 'succeeded' THEN 'succeeded'
       WHEN status = 'failed' THEN 'failed' ELSE 'unknown' END AS local_status,
  CASE WHEN details->'storage'->>'offsite' = 'not-configured' THEN 'not-configured'
       WHEN details->'storage'->>'offsite' = 'skipped-unverified' THEN 'skipped-unverified'
       WHEN details->'storage'->>'offsite' = 'failed' THEN 'failed'
       WHEN details->'storage'->>'offsite' = 'succeeded' THEN 'succeeded' ELSE 'unknown' END AS offsite_status
FROM maintenance_backup_runs;
CREATE VIEW maintenance_restore_assurance AS
SELECT rehearsal_id, backup_id, workflow_id, status, started_at, completed_at,
  details->>'format' AS format
FROM maintenance_restore_rehearsals;
GRANT SELECT ON maintenance_backup_assurance, maintenance_restore_assurance TO control_writer;

-- Sequence high-water marks are required for a logical restore. Read only.
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO maintenance_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE erwin IN SCHEMA public GRANT SELECT ON SEQUENCES TO maintenance_reader;
