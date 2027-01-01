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
- Temporal history archive verification is **not active execution recovery**. A separate authenticated paired checkpoint binds application PostgreSQL, memory, Temporal state and visibility to one independently fenced capture point. Its due time is 23 hours after the capture point (NOT completion), with a 26-hour stale alert independent of the online history archive. A 23-hour threshold leaves a one-hour budget for scheduling jitter, fencing, capture and failures; an actual 24-hour RPO still requires an activated, tested external all-writer fence and timely successful captures.
- Recovery is terminal-only by a global administrator on fresh isolated targets. Dashboard buttons start backups and integrity rehearsals, never overwrite a live database or restart live workflows.

## Backup destinations

The dedicated local maintenance backup volume (`MAINTENANCE_BACKUP_ROOT=/backups`) is the default. New backups write:

- `manifest.json`: non-sensitive retention marker only (format, identifier, policy and timestamps).
- `manifest.json.gz.enc`: authenticated encrypted manifest, counts, per-stream digests, sequence high-water marks and file identities.
- `postgres/<table>.jsonl.gz.enc`: one bounded PostgreSQL cursor stream per public base table, with numeric values preserved as database JSON text, including generated identity high-water marks.
- `temporal/history.jsonl.gz.enc`: workflow summary records and paged history-event records for each listed execution and its bounded, contiguous authoritative history prefix (never assume visibility's history length is current). The archive is not an importable Temporal persistence database.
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

Backup alerts use the durable shared background notification reservation from #126. The scheduled worker reserves sanitized pending alerts, including separate paired-checkpoint failure/staleness, visible in the Admin dashboard, deduplicated across replicas and retained through failures. A failed external capture writes an authenticated opaque failure marker; the next health scan reserves it, with a 48-hour discovery window. If the backup volume or the entire maintenance service is unavailable, this internal monitor cannot provide an independent external alert.

### Private pull-only delivery interface

On the existing private maintenance API (not the public dashboard origin), backup delivery is **disabled by default**. A dedicated global admin service identity with the sole `backup-alert:deliver` scope is required; an ordinary maintenance, Project-scoped, or browser identity cannot claim or settle alerts. An operator-installed independently approved receiving environment may provide the non-secret binding `BACKUP_ALERT_DELIVERY_BINDING` (JSON containing exactly `tokenId`, `destinationRef`, and `senderRef`, with the latter two opaque SHA-256 references). The token identifier must match the dedicated service identity; a malformed or absent binding prevents claims. This configuration does not install a provider, select a channel, or implement any sender.

- `POST /maintenance/backup-alerts/claim` with an empty object returns 204 if no eligible pending installation backup alert; otherwise a single opaque notification ID, ephemeral claim token, expiry, immutable destination/sender references, allowlisted type and fixed redacted message. Reservation and binding persist atomically before returning. No source paths, database/backup contents, arbitrary text, provider credentials or raw destinations are exposed.
- `POST /maintenance/backup-alerts/settle` requires the exact returned notification ID, claim token, destination/sender references and outcome. A delivered attestation additionally requires a receipt reference (opaque SHA-256 digest of the independently verified positive receipt); wrong identity, reference or reused receipt across events fails closed. Only the separately authorized consumer may attest an actual verified receipt. The server does not itself call a provider and cannot independently prove a remote receipt.
- A definite rejection is permitted only while the exact live attempt is current, before expiry, with authoritative no-send evidence supplied by the authorized consumer. Uncertain/lost acknowledgments are never eligible for automatic repost; the exact retained claim can accept a late positive receipt. The same bound receipt/outcome is idempotent, not a new delivery. Changing configuration does not rebind a prior claim or permit retries to a different destination; reconcile exact prior evidence or retain uncertainty. Audit only opaque notification IDs, destination class, outcome and hashed actor references. No claim tokens, arbitrary message text or raw provider receipt details are logged.

The server does not initiate a network call, store Slack credentials, select a Slack channel, or introduce a direct Slack/n8n sender. Synthetic API/DB fixtures validate only the defensive state transitions and receipt-binding contract. A separately approved consumer, explicit fixed destination, operator-managed credential setup and an actual single synthetic channel receipt are still required; do not send or claim live delivery until authorized and verified. Never expose the private maintenance API or credentials in a browser/client workflow. The existing Slack DM decision flow is separate and unchanged. The operator selected a separate official n8n integration as the intended consumer environment; this is a design decision only, not an installed workflow or verified delivery route. Its credentials and fixed channel must be configured by the operator in a separately approved environment, not in this repository. The approved consumer must keep its exact positive provider receipt (workspace, channel, bot and message reference) long enough for reconciliation, bind it to the immutable alert and submit only the canonical receipt digest; the server cannot attest provider delivery independently.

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

### Planned-downtime coherent application + Temporal state + visibility checkpoint

Use the **external** installation supervisor, not a workflow on the Temporal server that it must fence. The supported planned-downtime entry points are `runPlannedCoherentBackup` and `recoverPlannedDowntimeCheckpoint` in `dist/planned-downtime-checkpoint.js`, with `PostgresCheckpointAdmission` in `dist/postgres-checkpoint-admission.js` and a persistent private `FileDowntimeJournal`. The deployment-specific service lifecycle adapter is installed independently by the operator. No generic shell runner, Docker socket, production service stop/start command, role grant, credential or scheduled task is installed by this change.

#### Installation contract and operating window

Configure one installation-specific supervisor outside both application and Temporal workers. Its **complete registered inventory** must include intake, application writers, memory writers and every Temporal server/worker that can write; include pre-stopped services and externally managed memory writers. The independently authorized lifecycle adapter must be able to:
- snapshot exact existing running/stopped states and whether intake is open;
- close intake and drain in-flight application/Temporal effects, including visibility projection; stop registered writers and hold an exclusive management-plane lease inhibiting their restart and all memory writes continuously;
- assert that the same lease has remained held from fencing to artifact publication, not merely that services are presently stopped;
- hold intake closed independently of database availability during recovery, restore only previously running registered services after admissions reopen, verify their original states/readiness, and only then restore the prior intake state.

A process-local Boolean, one service's pause, or momentary absence of connections is insufficient. An immutable/read-only memory snapshot is a suitable adapter strategy where the installation cannot otherwise fence memory writers. Never use an installer or adapter that cannot prove the complete inventory and continuous lease.

For PostgreSQL, configure a separate management database in the **same cluster** as the three distinct source DBs. The operator provisions an outside-supervisor management identity able to inspect client sessions, read the immutable cluster system identifier and modify admission for the exact source database owners; do not put its credentials in application or maintenance containers. The dedicated capture pools are pre-established SELECT-only source readers (one independent pool per database, `max: 1`, `idleTimeoutMillis: 0`; configure a nonblocking idle-error handler). Provide an explicit installation ID and exact three source names. Protect the management plane against other privileged actors changing admission, recreating source DBs, or restarting services during its exclusive lease. The fixed cluster-wide advisory lock serializes cooperating supervisors even with different installation IDs or overlapping source DB sets, not arbitrary external administrators. Use one canonical installation identity and persistent intent journal for the same writer/database inventory.

An independent scheduler may probe due every 30 minutes; daily checkpoint eligibility is **23 hours from the last authenticated capture point**, not completion. The outer scheduler must supply its explicitly configured installation-bound `ApprovedDowntimeWindow` (start/end UTC, unique window ID, maximum 2h). Recommend a small approved daily operating window initially, sized by actual drain/capture/restart evidence; an arbitrary due signal or an out-of-window invocation cannot stop services. An expired window aborts capture publication and still permits restoring the original installation safely. Schedule frequency, outage tolerance and actual service management are owner decisions. Failed captures and missing windows cannot magically satisfy a 24h recovery objective; monitor the independent scheduler and 26h stale alert.

Use a private durable journal outside any source DB and separate from the backup artifact root, with exclusive supervisor access and a persistent parent directory. Its immutable intent records installation ID, window ID, cluster system identifier, DB names/OIDs and original admission and writer/intake states (no credentials or source content). It is fsynced **before** the first service mutation; incomplete or mismatched journals fail closed. Under the same management session the coordinator:
1. Acquires the installation advisory lock, checks for previous interrupted intent, checks due and the approved window, and verifies complete registered inventory.
2. Pins three exact source reader sessions to the management cluster; closes/drains intake, stops app/memory/Temporal writers and proves the continuous external restart/write fence.
3. Atomically switches all three source database admissions to `ALLOW_CONNECTIONS false`. Existing connections are never killed. Verify there are exactly the three pinned reader sessions and no prepared transactions; any unexpected writer/session or changed OID aborts. New clients, even privileged ones, cannot connect while admissions remain closed. Recheck database and external lifecycle fence at every stream/publication boundary; a lost reader fails closed.
4. Captures application rows, memory and both state/visibility DBs under one authenticated pair ID; publishes the manifest only after final fence check. Failure reports are authenticated and observed by the existing durable backup health outbox. Retain pairs 35 days/13 months as before.
5. Reopens only the original OID-matched admissions, restores and verifies only original writer states, then restores the original intake state and clears the durable intent. On error the same recovery path runs; if release/readiness is uncertain, conservatively hold intake closed and require operator recovery, not blind retry.

After a process crash, a new supervisor must first use the **same management database, installation configuration and journal** to call `recoverPlannedDowntimeCheckpoint`. It never starts a new capture while an intent exists, even if the previous checkpoint is fresh. Recovery does not need a connection to the blocked source databases. It restores admissions from the OID-verified original policy and reopens intake only after readiness. If the cluster identifier differs, a database name resolves to another OID, the inventory is incomplete, or management lock is unavailable, fail closed and investigate. Do not manually clear the journal, recreate DBs, or run a different supervisor while recovery is pending.

The previous explicitly-confirmed manual terminal capture remains available for an operator-managed fully fenced installation; it is not an automatic supervisor and its confirmation flag cannot enforce service isolation:
```sh
node dist/coherent-checkpoint-cli.js due /backups
node dist/coherent-checkpoint-cli.js capture-if-due /backups erwin temporal temporal_visibility --confirm-externally-fenced:erwin,temporal,temporal_visibility
```
Only the independent planned-downtime entry point enforces its configured window, actual DB reconnect fence, write-ahead recovery intent and lifecycle restoration. No production adapter/scheduler/management credentials have been activated by this repository. Production active-state RPO requires the operator's complete deployment inventory, authorized operating window, management-plane fence and empirical measurements. No assertion of live production duty-cycle or 4h RTO is made.

For isolated recovery, select exactly one verified pair, prepare fresh matching schema-only application, state and visibility databases with `erwin_restore_` names and no connected workers/servers, and provide the three isolated administrator URLs (application via `MAINTENANCE_RESTORE_DATABASE_URL`). Choose a new private memory output directory distinct from the source:
```sh
node dist/coherent-checkpoint-cli.js restore /read-only/paired-<32hex> erwin_restore_app erwin_restore_state erwin_restore_visibility --confirm-isolated:erwin_restore_app,erwin_restore_state,erwin_restore_visibility /isolated/new-output
```
If ANY part fails, discard/reprepare **all three** isolated targets, never start a partially restored server. The CLI never starts services. Start only an isolated matching Temporal server after success; verify app links correspond to the same Run IDs, visibility and active execution recovery, then independently authorize any real cut-over. The CI fixture measures downtime and recovery from authenticated pair selection through schema setup/startup and same-Run resume, includes actual source reconnect denial, failed capture rollback and interrupted-supervisor recovery. It is not measured production RTO; operator must schedule monthly isolated rehearsals with representative deployment sizes, and record dated duration/versions/size/selection assurance before GA. The existing monthly logical rehearsal remains useful but is not full service recovery.

### Actual Temporal state and visibility recovery (legacy separately collected checkpoint)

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
