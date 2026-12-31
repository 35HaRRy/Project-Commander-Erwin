# Backup, restore and retention policy

This policy applies to the Stage 1 PostgreSQL event store, exported Temporal workflow histories and memory repositories.

## Retention periods

| Data | Retention | Cleanup behavior |
| --- | --- | --- |
| Live workflow history | Retained indefinitely while the workflow has no terminal `close` event | Never deleted by retention cleanup |
| Closed workflow event history | 365 days after terminal `close` | Archived in `maintenance_audit_archive` before deletion |
| Audit evidence | Indefinitely | Immutable cancellation, decision, budget, artifact and archived audit records are not expired |
| Daily backup artifacts | 35 days | Expired complete backup directories removed |
| Incomplete attempt without manifest | 24 hours | Interrupted attempt directory removed, not unrelated files |
| Monthly backup created on first day of month | 13 months (397-day conservative upper bound) | Never shorten retention for a storage allowance |
| Restore rehearsal evidence | 13 months | Legacy rehearsal directories expire; PostgreSQL reports retain dated evidence |

Encrypted v2 retention authenticates the encrypted manifest before trusting its completion date. A damaged or mismatched manifest is retained for investigation, not automatically deleted. A reporting or off-site failure must not erase a completed local artifact.

## Recovery objectives

- **RPO target:** 24 hours for daily backups of the application database, history and memory. Alert at 26 hours since the last successful encrypted backup, including the absence of one.
- **RTO target:** 4 hours after selection of a verified backup and matching recovery schema. Record measured elapsed time, image/schema versions and sizes during isolated rehearsal rather than claim production RTO from tiny synthetic data.
- **Restore assurance:** monthly restore rehearsals authenticate encrypted streams, stage exact JSONL rows in a transaction-isolated temporary PostgreSQL table and compare their readback hash/count, verify memory hashes without retaining plaintext copies, and verify archived Temporal history records. Legacy JSON backups are still readable by the rehearsal.
- Temporal history archive verification is **not active execution recovery**. Live Temporal state and visibility require a coordinated quiesced persistence checkpoint (runbook below) or a separately approved coherent database snapshot. Daily online backups do not establish a 24-hour RPO for active server persistence.
- Recovery is terminal-only by a global administrator on fresh isolated targets. Dashboard buttons start backups and integrity rehearsals, never overwrite a live database or restart live workflows.

## Backup destinations

The dedicated local maintenance backup volume (`MAINTENANCE_BACKUP_ROOT=/backups`) is the default. New backups write:

- `manifest.json`: non-sensitive retention marker only (format, identifier, policy and timestamps).
- `manifest.json.gz.enc`: authenticated encrypted manifest, counts, per-stream digests, sequence high-water marks and file identities.
- `postgres/<table>.jsonl.gz.enc`: one bounded PostgreSQL cursor stream per public base table, with numeric values preserved as database JSON text, including generated identity high-water marks.
- `temporal/history.jsonl.gz.enc`: workflow summary records and paged history-event records for each listed execution and its captured history prefix. The archive is not an importable Temporal persistence database.
- `memory/<ordinal>.gz.enc`: encrypted compressed memory file streams; relative file identities are inside the encrypted manifest.

Compression (gzip) precedes AES-256-GCM encryption, each artifact with an independent random nonce and authenticated backup/file identity. A temporary ciphertext is published by atomic rename after the final authentication tag is written. No new plaintext backup content reaches the backup volume. New streaming records have a bounded 16 MiB JSONL record size; unexpected oversized records fail explicitly rather than silently truncate. The oldest plaintext backups retain their original format for legacy restore compatibility; they must be protected by the administrator until their retention expires or an independently verified encrypted replacement is selected.

Local-only protection is explicitly shown because device loss could destroy both service and backup. A verified zero-cost off-site adapter must check the actual account's remaining free storage, requests, recovery traffic and hard zero-overage cap. The shared admission helper conservatively projects 50 copies (including calendar-boundary allowance), and budgets upload, verification, retrieval and cleanup requests; the adapter must atomically reserve remaining allowance across replicas, enforce the provider cap, account for current usage and lifecycle, and publish the manifest last. Without a trusted verified adapter, as in this release's default configuration, **no external upload occurs**. A failed or uncertain remote copy leaves the successful local encrypted backup intact and is reported separately. Synthetic allowance/transfer failures test this contract; no S3 provider's free plan, credentials or actual upload are asserted as verified.

## Access boundaries and configuration

- `maintenance_reader` has SELECT for backup tables and sequence state, no application writes.
- `maintenance_writer` may write job/notification state, archive audit evidence, and delete expired `lead_events` only under existing RLS constraints.
- Worker is the only backup writer; maintenance API backup mount is read-only. Dashboard exposes bounded job summaries through dedicated views and global Admin-only endpoints. Mutations require fresh browser authentication/CSRF or existing scoped maintenance service credentials with a global Admin role.
- Production requires a **random 32-byte base64 key**, `MAINTENANCE_BACKUP_KEY`, provisioned outside the backup volume and separately escrowed in managed secrets. Generate it in the approved admin environment, e.g. `openssl rand -base64 32`. Do not commit it or pass it as a CLI argument. Local Compose uses a fixture-only development key rejected in production. Recovery uses the original key; do not rotate/discard older keys before their retained backups are no longer needed.
- Backup contents, keys, database credentials, per-file paths and raw error messages are not emitted in maintenance telemetry. Installation-level spans record opaque workflow/execution references, retry attempt, duration and outcome, without fabricated Task/Run tags. A collector failure cannot interrupt maintenance.

## Scheduled jobs

Temporal schedules created idempotently by the maintenance worker, preserving existing enabled/paused state:

- `pc-erwin-backup-daily` — daily encrypted backups;
- `pc-erwin-restore-monthly` — monthly isolated integrity rehearsals;
- `pc-erwin-cleanup-daily` — retention;
- `pc-erwin-backup-health` — every 30 minutes check 26-hour staleness and export/off-site failures.

Backup alerts use the durable shared background notification reservation from #126. The scheduled worker reserves sanitized pending alerts visible in the Admin dashboard, deduplicated across replicas and retained through failures. Synthetic delivery tests exercise the existing reservation/delivery contract. Live Slack/n8n delivery for this new alert kind is deliberately not wired pending explicit authorization; no new external credentials, message, or transport.

## Terminal-only recovery runbook

**Never point these commands at an existing/live database.** Select a verified backup with its original encryption key. Quiesce intake, workers and all writers; identify mutually consistent application data, memory and Temporal persistence checkpoint. If no coherent checkpoint is available, stop and plan explicit reconstruction rather than claim active workflows were restored. Supply matching PostgreSQL/Temporal versions and schema DDL or matching migrations, prepared before recovery. Keep source backups read-only and restore to fresh isolated targets; independently verify integrity and application behaviour before any owner-authorized service cut-over.

### Application PostgreSQL and memory

1. Provision a new database named `erwin_restore_<unique>` with the exact original public tables/sequences and **no data** (including no preseeded migration rows). Keep all application/worker clients disconnected. A schema-only dump of the matching release or equivalent reviewed DDL can be prepared in advance. Use administrator credentials restricted to this isolated target. Recovery may temporarily set `session_replication_role` within the transaction; source roles and credentials are not recreated automatically.
2. Set `MAINTENANCE_RESTORE_DATABASE_URL` and `MAINTENANCE_BACKUP_KEY` through an approved secret mechanism, not shell history. The URL must name the confirmed isolated database.
3. Execute from the built release, replacing all example identifiers:
   ```sh
   node dist/maintenance-restore-cli.js /read-only/backup-<id>-attempt-1 backup-<id>-attempt-1 erwin_restore_example /isolated/restore-output --confirm-isolated:erwin_restore_example
   ```
   The output directory must be new, private and separate from the protected backup. The CLI verifies authenticated encrypted artifacts and stages memory plus history archive, then restores application rows transactionally, verifies inserted values/counts, revalidates all foreign keys and restores sequence next values transactionally. It rejects a nonempty or mismatched target and active connections. The Temporal JSONL output is a history archive, not executable state. For legacy plain JSON only, use the legacy integrity rehearsal and a separately reviewed administrator import; do not pretend the old array format contains sequence state.
4. Review dated verification output, check application read-only access, required credentials, account policy, and data/sample checks. Do not switch production endpoints or start dispatch automatically.

### Actual Temporal state and visibility recovery

A coherent terminal checkpoint requires **all Temporal server nodes stopped and fenced from reconnecting** across both persistence databases throughout capture. Stop API/workers/other writers and preserve a paired application checkpoint and memory state at the same coordinated maintenance point. Temporal's history API backups alone cannot resume an active execution.

1. Record both source database names, matching schema-only DDL, Temporal server image/version, and the paired application backup ID. Configure separately authorized SELECT-only source credentials in `MAINTENANCE_TEMPORAL_STATE_DATABASE_URL` and `MAINTENANCE_TEMPORAL_VISIBILITY_DATABASE_URL`. No provider credential is required. The terminal CLI checks source names and absence of other client connections before and after export; this is a safety check, **not a replacement for fencing**.
2. With both source databases quiesced and the key escrowed, capture to a new private directory:
   ```sh
   node dist/temporal-persistence-cli.js capture /isolated/temporal-<32hex> temporal-<32hex> temporal temporal_visibility --confirm-capture:temporal,temporal_visibility
   ```
   The authenticated checkpoint metadata binds both compressed encrypted JSONL snapshots. Preserve both state and visibility, the paired application backup and original key. This manually coordinated checkpoint does not claim an automated online persistence snapshot.
3. Provision two **new empty** isolated target databases (names start `erwin_restore_`), with schema-only DDL matching the source version. Keep the target Temporal server stopped. Set the same two URL variables to the isolated target administrator connections. Restore both:
   ```sh
   node dist/temporal-persistence-cli.js restore /read-only/temporal-<32hex> temporal-<32hex> erwin_restore_state erwin_restore_visibility --confirm-restore:erwin_restore_state,erwin_restore_visibility
   ```
   If either restore fails, do not start the server; discard/reprepare the two isolated targets after inspection and retry from the verified pair. No code drops actual database targets or reconnects production services.
The restore verifies the original Temporal rows before remapping only the `schema_version.db_name` lookup key to the fresh target database name, leaving version and workflow values unchanged (Temporal v1.29.1 [PostgreSQL schema version lookup](https://github.com/temporalio/temporal/blob/v1.29.1/common/persistence/sql/sqlplugin/postgresql/admin.go)). Both targets must be discarded on any failure.

4. Start a new isolated Temporal server with matching version and the restored state and visibility DBs, no auto-initialization or production worker credentials. Confirm namespace, exact workflow/run identities and history, and validate continuation under an isolated worker using known synthetic signals. Review application and memory consistency against the paired backup. A general availability restore assurance claim requires dated operator evidence from the authorized real installation, not just this test.
5. Separate authorization is required before any production replacement/cut-over.

The dedicated CI fixture `test/temporal-persistence-recovery.test.mjs` provisions disposable PostgreSQL and Temporal services, records a live synthetic workflow waiting for a signal, stops the source, captures and restores both persistence databases, starts a separate server and resumes the **same execution** with the original input and known signal. It also rehearses a separate application PostgreSQL restore with exact big numeric values, FK/identity sequence verification and empty-target enforcement. This is actual isolated service recovery evidence, not a production RPO/RTO measurement or proof of automated coherent online checkpoints. The regular encrypted history/restore tests use the existing real Compose PostgreSQL/Temporal maintenance service.
