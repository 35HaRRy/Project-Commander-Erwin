# Run Recovery and Jira Edits

This document describes how PC Erwin recovers blocked or failed Runs and reacts to Jira edits while keeping independent Lead workflows progressing.

## Recovery Commands

When a Run pauses at a recovery checkpoint (`budget-block`, `failed-step`, or `blocked-step`), the supervisor can issue one of three commands through Slack (`recovery:continue`, `recovery:restart-from-plan`, `recovery:cancel`), Jira labels (`erwin:continue`, `erwin:restart-from-plan`, `erwin:cancel`), or the supervisor API (`POST /runs/:jiraKey/:run/recovery`):

- **`continue`**:
  - On a `budget-block` checkpoint, `continue` is recorded as an explicit extra-budget approval in `task_budget_decisions` using a deterministic `decision_id` (`recovery-budget:<jiraKey>:<run>:<checkpointId>`), so retrying the command never double-approves the budget.
  - On a `failed-step` checkpoint, `continue` retries from the failed step.
- **`restart-from-plan`**: Clears downstream plan/implementation/review state, records a `replan-executed` event, and restarts the Run from the `plan` step.
- **`cancel`**: Resolves the checkpoint, invokes idempotent cancellation cleanup (`cleanupCancelledRun`), and stops the Run cleanly.

### Idempotency and Late Replies

- Every command carries a `commandId` stored in `run_recovery_commands`. Retrying an already-processed `commandId` returns `duplicate` without re-applying the command or budget increase.
- A command targeting an already-resolved checkpoint, a mismatched execution ID, or a finished Run returns `stale` (HTTP `409` on the API, ephemeral stale notice in Slack).

## Jira Edits

Signed Jira `jira:issue_updated` webhooks (and `POST /tasks/:jiraKey/jira-edits`) are classified by `src/jira-edits.ts`:

- **Description change**: Signals `jiraEdit` to the active Lead workflow (`eventId` deduplicated). The workflow lets the current step finish, then updates the Task description, invalidates the plan and PR approval, records `replan-executed`, and replans from `plan`. If the new plan is identical, the existing implementation is kept. Edits that change only formatting, whitespace or line endings are ignored. The description is read from Jira again before merge, so an edit whose webhook was missed also stops the merge. An edit made while the PR waits for merge checks removes it from the merge queue. Labels are read at the same time, so a `deploy` label added after intake still applies.
- **Cancellation** (status moved to Cancelled, or `erwin:cancel` label): Requests human cancellation in `run_cancellations`, records `jira-cancel-received`, cancels the Temporal workflow, and runs idempotent cleanup.
- **Reopen** (status moved from Done/Cancelled/Failed to an active status): Allocates the next Run number in `jira_task_reopens` under a per-Task PostgreSQL advisory lock (`UNIQUE (jira_key, previous_run)` and `PRIMARY KEY (reopen_event_id)`), ensuring duplicate and concurrent reopen webhooks allocate exactly one new Run number.

## Schema and Endpoints

- Migration: `db/025-run-recovery-jira-edits.sql` (`run_recovery_checkpoints`, `run_recovery_commands`, `run_recovery_events`, `jira_task_reopens`). The `migrate` Compose service applies it automatically on startup, to fresh and existing volumes alike. See [schema migrations](local-simulation.md#schema-migrations).
- `POST /runs/:jiraKey/:run/recovery`: Issue a recovery command (`continue`, `restart-from-plan`, `cancel`).
- `GET /runs/:jiraKey/:run/recovery`: Inspect checkpoints, commands, and recovery events for a Run.
- `GET /tasks/:jiraKey/reopens`: Inspect allocated reopen Run numbers for a Task.
- `POST /tasks/:jiraKey/jira-edits`: Submit a Jira edit event payload for classification and handling.

## Durable Git workspaces (#180)

Temporal recovery commands and Git workspace checkpoints are separate evidence. The
supervisor's existing `continue` command retries the failed step in the same Run.
Native implementation records the verified red and green local commits (commit and
tree SHA) in the implementation checkpoint JSON. The independent ACP Test writer
records its verified Git revision in acceptance evidence. The Git objects are pinned
under `refs/pc-erwin/workspace-checkpoints/<scope digest>/<commit SHA>` in the
configured durable project repository, not the disposable worktree. Back up this
repository and its refs alongside the database; deleting the repository itself is
not workspace recovery. No Git checkpoint ref is sent to the delivery remote.

On retry the worker verifies the scoped pin and tree, checks repository identity and
ancestry, restores an absent worktree at the exact commit, and verifies the working
tree/index before skipping completed work. A recreated worktree invalidates its
isolated-build initialization marker, so ignored dependencies are initialized again.
Correction retries select only checkpoints for their exact correction round; the
independent reviewer restores the verified revision before reading the workspace. It must not silently overwrite dirty,
ahead, mismatched, or foreign worktrees. If an interrupted uncompleted step leaves
local changes, move that worktree aside using the existing operator cleanup
procedure, retain the durable project repository, and retry. Legacy evidence without
a Git revision fails closed; a supervisor must start a fresh validated step rather
than treat old unbound evidence as verified.

The delivery branch is pushed normally (never forced) only after the green step
and dependency gate. The dependency fingerprint is bound to the verified green
commit; CI, independent review and PR approval are already bound to the published
PR head and require new evidence when it changes. A recorded completed delivery
uses the same PR and skips repeated publication; an uncertain response is reconciled
through the existing exact-branch PR lookup and normal idempotent push. The
`restoreWorkspaceCheckpoint` API accepts child-scoped pins for #145 integration;
the child orchestration, merging and conflict escalation remain #145's scope.

Workspace checkpoint save/validation/restore events use the existing bounded OTLP
exporter, report step and duration, and never report Git paths, content, or provider
payloads. Existing model usage and settlement records are not charged again on
workspace restoration.
