# Stuck work detection and supervisor alerts

PC Erwin uses Temporal activity heartbeats and step elapsed time to detect stalled active work and send an actionable Slack alert to the configured supervisor without interfering with deliberate waits or human reminder schedules.

## Initial alert thresholds

All thresholds are configurable via environment variables on the API service (`compose.yaml`):

| Setting | Environment variable | Default | Purpose |
| --- | --- | --- | --- |
| Heartbeat stall threshold | `STUCK_WORK_HEARTBEAT_THRESHOLD_MS` | `300000` (5 minutes) | Initial alert threshold when an active step has not reported a heartbeat |
| Step elapsed threshold | `STUCK_WORK_ELAPSED_THRESHOLD_MS` | `1800000` (30 minutes) | Alerts if a single active step exceeds its maximum elapsed time even while heartbeats continue |
| Repeat suppression window | `STUCK_WORK_REPEAT_SUPPRESSION_MS` | `1800000` (30 minutes) | Suppresses duplicate alerts for the same active incident until the window expires |
| Check interval | `STUCK_WORK_CHECK_INTERVAL_MS` | `60000` (1 minute) | Durable Temporal Schedule interval at creation |

Diagnostic link base URLs are configured with `PC_ERWIN_PUBLIC_API_URL`, `TEMPORAL_UI_URL`, `STUCK_WORK_DASHBOARD_URL` (optional), and `JIRA_BASE_URL` (optional). Every link is validated as HTTPS (or loopback HTTP for local fixtures) without embedded credentials. In production, the canonical `PC_ERWIN_PUBLIC_API_URL` overrides separate dashboard/Temporal link settings: no private Temporal UI link is published. The authenticated Task detail and scoped evidence routes use the same HTTPS origin.

## Distinguishing stalled work from deliberate waits

- **Active work (`waitKind = 'none'`):** Evaluated against `heartbeatStallThresholdMs`, the activity's Temporal `heartbeatTimeoutMs` / timeout failure state (`heartbeat-timeout`), and `stepElapsedThresholdMs` (`elapsed-timeout`).
- **Deliberate human wait (`waitKind = 'awaiting-human'`):** Never triggers a stuck-work alert. Human decision gates (`clarity-gate`, `plan-approval`, `human-approval`, `rollback-approval`, `budget-approval`, `agent-task-proposal`) keep their own ADR-0011 reminder schedule: first reminder at **24 hours**, then every **7 days**, indefinitely.
- **Deliberate quota wait (`waitKind = 'waiting-quota'`):** Never triggers a stuck-work alert while a Run is waiting on a provider 5-hour window reset, rate limit, or weekly pace decision (ADR-0009).
- **No automatic cancellation (ADR-0011):** Stuck-work alerts never cancel a workflow. The supervisor inspects diagnostics and chooses whether to wait, cancel, or recover.

## Alert lifecycle, repeat suppression, and recovery

1. **Delayed heartbeat:** When heartbeat age reaches `STUCK_WORK_HEARTBEAT_THRESHOLD_MS`, PC Erwin atomically opens an `alerting` incident in `stuck_work_incidents` and reserves a notification before attempting a Slack DM through n8n (`N8N_DECISION_URL` + `N8N_DECISION_TOKEN` to `STUCK_WORK_SUPERVISOR_ID` or `SLACK_SUPERVISOR_ID`). Use `STUCK_WORK_SUPERVISOR_ID` for alert-only Compose setups without interactive Slack decision callbacks.
2. **Repeat suppression:** Repeated checks for the same incident and severity within `STUCK_WORK_REPEAT_SUPPRESSION_MS` increment `suppressed_count` without sending duplicate Slack messages. Once the suppression window elapses, a distinct repeat alert is reserved. Failed or uncertain delivery stays visible in the Run history; see [background work](background-work.md).
3. **Timeout escalation:** If a `delayed-heartbeat` incident escalates to `heartbeat-timeout` or `elapsed-timeout`, PC Erwin alerts immediately even inside the suppression window, then suppresses duplicate timeout alerts for the next suppression window.
4. **Delivery safety:** If Slack/n8n delivery fails, the incident is not marked as alerted, so the next check retries notification.
5. **Recovery:** When a fresh heartbeat arrives or the step transitions into a deliberate wait or terminal state, the active incident transitions to `status = 'recovered'` with `recovered_at` and `recovery_detail`. A later stall opens a new incident and alerts immediately.

## Slack alert contents

Each alert includes:

- **Task:** Jira key and Run number (e.g., `ERW-44 Run 1`)
- **Workflow:** Temporal `workflowId`, `executionId`, current `step`, and `activityType`
- **Diagnosis:** alert reason (`delayed-heartbeat`, `heartbeat-timeout`, or `elapsed-timeout`), heartbeat age, elapsed time, and actionable supervisor guidance
- **Diagnostic links:** Task diagnostics (`/dashboard/tasks/:jiraKey/:run`), Temporal workflow UI (local fixtures only), Run event timeline (`/simulated-runs/:jiraKey/:run/events`), stuck-work history (`/runs/:jiraKey/:run/stuck-work`), and Jira Task URL when configured

## API endpoints and operational checks

- `GET /stuck-work/config` — inspect active thresholds, human reminder schedule policy, and Slack delivery configuration.
- `GET /stuck-work/incidents?status=alerting|recovered|all` — list active or historical stuck-work incidents.
- `GET /runs/:jiraKey/:run/stuck-work` — inspect active and historical stuck-work incidents for one Run.
- `POST /stuck-work/evaluate` — evaluate a `WorkObservation` against the configured thresholds and persist/notify accordingly.

## Database migration

The `migrate` Compose service applies `db/034-stuck-work.sql` and `db/057-background-notifications.sql` automatically on startup, to fresh and existing PostgreSQL volumes alike. See [schema migrations](local-simulation.md#schema-migrations).
