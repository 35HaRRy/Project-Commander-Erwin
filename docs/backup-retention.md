# Backup, restore and retention policy

This policy is the operational boundary required before retention cleanup is enabled. It applies to the Stage 1 PostgreSQL event store, exported Temporal workflow data and memory repositories.

## Retention periods

| Data | Retention | Cleanup behavior |
| --- | --- | --- |
| Live workflow history | Retained indefinitely while the workflow has no terminal `close` event | Never deleted by retention cleanup |
| Closed workflow event history | 365 days after the workflow's terminal `close` event | Copied to `maintenance_audit_archive`, then expired rows are deleted from `lead_events` |
| Audit evidence | Retained indefinitely in `maintenance_audit_archive` and in immutable cancellation, decision, budget and artifact tables | Never deleted by retention cleanup |
| Daily backup artifacts | 35 days | Expired backup directories are removed from the backup destination |
| Incomplete backup attempt artifacts without a manifest | 24 hours | Interrupted attempt directories are removed without affecting newer attempts or unrelated files |
| Monthly backup artifacts created on the first day of a month | 13 months | Removed only after the monthly retention expires |
| Restore rehearsal evidence | 13 months | Expired rehearsal directories are removed; rehearsal reports stay in PostgreSQL |

The initial cleanup implementation only expires data covered by this table. Cancellation records, human decisions, budget ledger rows, run artifacts and archived audit evidence are required audit evidence and are never expired automatically.

## Recovery objectives

- **Recovery point objective (RPO):** 24 hours, because protected data is exported by daily backups.
- **Recovery time objective (RTO):** 4 hours for service restoration work after a verified backup is selected.
- **Restore assurance:** monthly restore rehearsals restore the latest successful backup into an isolated PostgreSQL schema and an isolated filesystem directory. Representative PostgreSQL rows, Temporal workflow histories and memory files are hash-verified. A failed rehearsal is stored in `maintenance_restore_rehearsals` with status `failed` and is returned by the maintenance API in `failedRestores`.
- **Isolation:** rehearsals never overwrite live tables, live workflow history or memory repositories. Temporary restore schemas are dropped after verification; hash-verified memory copies remain only in the isolated rehearsal evidence directory.

## Backup destinations

Backups are written below the maintenance backup root (`MAINTENANCE_BACKUP_ROOT`, `/backups` in the local Compose installation) on a dedicated Docker volume. Each backup uses a unique directory containing:

- `manifest.json` — policy version, source metadata, row/file counts and SHA-256 digests;
- `postgres/<table>.jsonl` — logical newline-delimited JSON exports of PostgreSQL tables visible to the read-only maintenance role;
- `temporal/executions.json` — workflow execution summaries and serialized histories exported through the Temporal client;
- `memory/<repository>/...` — exact file copies and hashes for each configured memory repository.

The local Compose installation treats `docs/` as the memory-repository stand-in so the rehearsal is repeatable without external credentials. Production installations configure `MAINTENANCE_MEMORY_REPOSITORIES` with the real repository paths.

## Access boundaries

- `maintenance_reader` is a read-only PostgreSQL role used only for backup export.
- `maintenance_writer` may write maintenance job tables, archive audit evidence and delete expired rows only from `lead_events`; row-level security blocks deletion of unexpired or live workflow history, and it cannot update audit evidence.
- Maintenance role passwords are provisioned by the one-shot `migrate` service from `MAINTENANCE_READER_PASSWORD` and `MAINTENANCE_WRITER_PASSWORD`. `maintenance-worker` does not hold owner-level database credentials or run migrations. Local Compose defaults are development-only values; production installations use `compose.production.yaml` where secrets are mandatory.
- Every maintenance API request requires `Authorization: Bearer <token>`. The Compose installation uses the documented development token `local-maintenance-token` unless `MAINTENANCE_API_TOKEN` overrides it; production installations must set a secret token. The published port is bound to loopback in the local installation.
- The maintenance worker is the only writer to backup artifacts. The maintenance API mounts the backup destination read-only.
- No cloud credential or external backup service is required for the Stage 1 local installation. Adding one is a separate human-approved change.

## Scheduled jobs

Temporal schedules owned by the maintenance worker run:

- `pc-erwin-backup-daily` — daily backups;
- `pc-erwin-restore-monthly` — monthly restore rehearsals;
- `pc-erwin-cleanup-daily` — daily enforcement of the retention periods above.

The schedules are created idempotently when the maintenance worker starts. Manual maintenance API triggers use the same workflows as the scheduled jobs.
