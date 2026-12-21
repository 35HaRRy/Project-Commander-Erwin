# Memory Consolidation (Task-Close and Weekly)

Under [ADR-0003](architecture/0003-memory-single-writer-consolidation.md), workers never write shared semantic (`memory/`) or procedural (`rules/`, `skills/`) memory directly. Instead, post-merge retro records append-only `memory_proposal_events`, and one serial consolidation process turns those proposals into human-approved PRs.

## Serial Coordination & Triggers

- **Single-writer lock:** Every consolidation run acquires a PostgreSQL session advisory lock (`pg_advisory_lock(410041, 1)`) and records a monotonically increasing `serial_sequence` in `memory_consolidation_runs`. Concurrent Task-close and weekly triggers execute strictly one after another with zero duplicate PR batches.
- **Task-close trigger:** When a merged Run completes its `close` step (`closeMergedRun`), the Temporal `lead` workflow triggers `consolidateMemoryOnTaskClose` (guarded by `patched('memory-consolidation')`). Failure is recorded in `memory_consolidation_runs` without blocking Jira closure.
- **Weekly schedule:** `maintenance-worker` registers the Temporal schedule `pc-erwin-memory-consolidation-weekly` (`0 3 * * 0` UTC) running `memoryConsolidationWeeklyWorkflow` across all pending project and global proposals.

## Deduplication, Precedence & History

- **Cross-Run deduplication:** Pending proposals targeting the same `(scope, project_key, change_kind, topic_key)` with equivalent normalized lesson text are merged into a single candidate change combining all `source_proposal_event_ids` and `evidence` items. Proposals matching an already-active entry are linked as `deduplicated-active` with no duplicate PR.
- **Project precedence over global:** `resolveEffectiveMemory(projectKey)` layers active project entries over active global entries by `(change_kind, topic_key)`. Project entries override global entries (`precedence: 'project-overrides-global'`) without deleting the global entry for other projects.
- **History preservation:** `memory_proposal_events` and `memory_entry_revisions` are append-only (`SELECT, INSERT` only). Every approved creation, update, or verified invalidation appends a new revision pointing to `supersedes_revision_id`.

## Human Approval PRs & Conflict Surfacing

- **Memory, rule, and skill PR batches:** Proposals are classified into `memory`, `rule` (`AGENTS.md`, `rules/`, `docs/standards/`), or `skill` (`skills/`, `.agents/skills/`, `.devin/skills/`, `.claude/skills/`) and grouped per scope/repository into `memory_consolidation_pr_batches` with a deterministic `.pc-erwin/memory-consolidation/<batchId>.json` approval artifact and `approvalMarker`.
- **Verified PR approval:** Entries do not become active until `POST /memory/consolidation/prs/:batchId/approve` verifies a current-head human `APPROVED` review and matching approval artifact via `githubPullRequestApprovalVerifier`.
- **Explicit conflict resolution:** Contradictory proposals (`proposal-vs-proposal`, `conflicting-invalidation`) or non-invalidation proposals contradicting active memory (`proposal-vs-active`) are held out of auto-merge, recorded in `memory_consolidation_conflicts`, summarized in the PR body, and resolved explicitly via `POST /memory/consolidation/conflicts/:conflictId/resolve` (`keep-existing`, `accept-proposal`, `merge-custom`, `reject-all`).

## Pinned Run Context

- At Run start, `pinRunAssignments` calls `pinRunMemoryContext`, writing an immutable snapshot (`run_memory_context_pins`, `ON CONFLICT DO NOTHING`) of the project's effective memory and `snapshot_sha256`.
- In-progress Runs retain their pinned snapshot even after newer corrections are approved; subsequent Tasks receive the newly approved revision at their own Run start.

## API Endpoints

- `POST /memory/consolidation/run` — run serial consolidation (`triggerKind: 'task-close' | 'weekly'`).
- `GET /memory/consolidation/runs`, `GET /memory/consolidation/runs/:runId` — inspect consolidation runs.
- `GET /memory/consolidation/prs`, `GET /memory/consolidation/prs/:batchId` — inspect PR batches and approval artifacts.
- `POST /memory/consolidation/prs/:batchId/approve`, `POST /memory/consolidation/prs/:batchId/reject` — verify human PR approval and activate entries, or reject a batch.
- `GET /memory/consolidation/conflicts`, `POST /memory/consolidation/conflicts/:conflictId/resolve` — list and explicitly resolve conflicts.
- `GET /memory/entries`, `GET /memory/entries/:entryId/history` — inspect active entries and append-only revision history.
- `GET /memory/effective/:projectKey` — inspect effective memory with project-over-global precedence.
- `GET /runs/:jiraKey/:run/memory-context`, `POST /runs/:jiraKey/:run/memory-context/pin` — inspect or pin a Run's immutable memory context.

## Database Migration

Fresh Compose volumes apply `db/031-memory-consolidation.sql` automatically. For an existing PostgreSQL volume, apply it once before starting the upgraded services:

```sh
docker compose exec -T postgres psql -U erwin -d erwin -v ON_ERROR_STOP=1 \
  -f /docker-entrypoint-initdb.d/031-memory-consolidation.sql
```
