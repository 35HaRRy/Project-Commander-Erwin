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
