# Jira Reconciliation and Safe Workflow Upgrades

## Fifteen-Minute Reconciliation Schedule

The maintenance worker registers the Temporal schedule `pc-erwin-jira-reconciliation-15m` (`*/15 * * * *`) with `ScheduleOverlapPolicy.SKIP`. Every fifteen minutes, `jiraReconciliationWorkflow` runs `reconcileJiraWithTemporal` across all managed Jira projects (`project_lifecycle` plus any legacy pilot record) to repair missed webhooks and Temporal-to-Jira status drift.

### Authoritative Status and Safety Rules

Temporal is the single source of truth for Run state; Jira is the visibility projection:

- **Missed `Ready` intake**: Starts `jira-lead/<jiraKey>/<run>` via `signalWithStart` (`jiraDelivery`) only when the project is `active` (ready), the issue is in exact status `Ready`, has a valid Run number, has no `disengaged` label, has no recorded cancellation, and no project kill-switch is active.
- **Status drift correction**: For any existing Temporal Run, derives the canonical Jira status (`In Progress`, `Awaiting Human`, `Blocked`, `Failed`, `Done`, `Cancelled`) from Temporal workflow status, open recovery checkpoints, pending human decisions, post-merge closure, deployment evidence, and cancellation records. Transitions Jira, updates the step field, and upserts the single `pc-erwin-run` comment (using PostgreSQL `comment_reserved` to prevent duplicate POSTs). Runs even if the project is `draining` so active Runs finish cleanly.
- **Jira cancellations and description edits**: If a Jira issue is moved to `Cancelled` while its Temporal Run is active, reconciliation records and requests cancellation on the Temporal workflow instead of overwriting Jira back to `In Progress`. If the meaning of the Jira description changed since the last recorded edit/reconciliation hash, reconciliation signals `jiraEdit` (`description-changed`) to the active workflow.
- **Outages and concurrency**: Transient Jira HTTP 503, HTTP 429 (honouring `Retry-After` via Temporal `nextRetryDelay`), and `ECONNREFUSED` errors retry cleanly via Temporal activity retries. Deterministic workflow IDs (`jira-lead/<jiraKey>/<run>`), `WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY`, and `comment_reserved` prevent duplicate workflows or duplicate Jira comments under concurrent webhook delivery and repeated reconciliation runs.

### When a Task is `Done`

A finished workflow is not enough. `Done` requires a confirmed merge and a completed close for the current Run and, for a Task labelled `deploy`, a successful deployment with a passed smoke test. Only `Done` releases dependent Tasks.

| Evidence for an ended Run | Jira status |
| --- | --- |
| Human cancellation | `Cancelled` |
| Exhausted CI or review attempts, deployment intervention, missing or pending deployment evidence | `Blocked` |
| Rollback waiting for approval | `Awaiting Human` |
| Delivery rolled back, or the workflow ended without evidence | `Failed` |

If Jira offers no transition to the required status, reconciliation records `transition-unavailable`. The project readiness check reports `jira-transitions-unavailable` before intake.

### Repairing earlier false `Done` records

Reconciliation never changes an existing `Done` on its own. It records a `historical-done-discrepancy` with a pending repair, which an operator approves singly or in bulk:

- `GET /reconciliation/jira/repairs?status=pending` lists the proposed corrections and their evidence.
- `POST /reconciliation/jira/repairs/approve` with `{ "repairIds": ["..."], "actor": "..." }` approves them. The next reconciliation applies each one after checking that the Task still belongs to the same Run and is still `Done`.

A repair changes only the Jira status, step and Run comment. It never starts a Run, and the webhook it causes is not treated as a reopen. If the evidence changes before the repair is applied, the approval is superseded and a new preview is recorded.

### Audit API

- `GET /reconciliation/jira/runs?limit=20` — lists recent reconciliation runs and their summary counts.
- `GET /reconciliation/jira/runs/:reconciliationId` — returns a reconciliation run and its per-issue action trail.
- `GET /runs/:jiraKey/:run/workflow-version` — returns recorded workflow version pins and live Temporal `workflowVersion` query state for a Run.

### Database migration

The `migrate` Compose service applies `db/037-jira-reconciliation.sql` and `db/038-jira-completion-repairs.sql` automatically on startup, to fresh and existing PostgreSQL volumes alike. See [schema migrations](local-simulation.md#schema-migrations).

## Safe Workflow Upgrades

`lead` and `jiraLead` preserve in-flight Runs across workflow upgrades using Temporal deterministic patching (`patched('lead-workflow-v2-upgrade')`) plus optional Worker Deployment build-ID pinning (`WORKER_BUILD_ID`, `WORKER_DEPLOYMENT_NAME`, `WORKER_VERSIONING_BEHAVIOR=PINNED|AUTO_UPGRADE`):

- **Active Runs** started before an upgrade stay on their pinned workflow path (`lead-v1`) and finish without non-determinism errors, verified by `Worker.runReplayHistory`.
- **New Runs** started after an upgrade take the patched path (`lead-v2`), record their version in `run_workflow_versions`, and report `lead-v2` via the `workflowVersion` Temporal query.
