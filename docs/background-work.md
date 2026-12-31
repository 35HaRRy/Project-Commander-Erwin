# Durable background work

The maintenance worker registers exactly one Temporal Schedule per namespace:

| Schedule ID | Workflow | Interval at creation |
| --- | --- | --- |
| `pc-erwin-task-scheduler` | `taskSchedulerTickWorkflow` | `SCHEDULER_POLL_MS` (5 seconds; 1–60 seconds) |
| `pc-erwin-stuck-work` | `stuckWorkTickWorkflow` | `STUCK_WORK_CHECK_INTERVAL_MS` (60 seconds by default) |

Both use the maintenance Task Queue, SKIP overlap and a one-minute catch-up window. Each tick scans current authoritative state, not a replay of old observations. Registration is create-if-absent: concurrent maintenance replicas and restarts retain operator pauses, action counts and schedule definitions. Update the existing schedule's interval through the authenticated Temporal administrative interface if changing it after initial creation; changing an environment variable does not overwrite an existing schedule. `MAINTENANCE_SCHEDULES_DISABLED=1` prevents registration, not execution of already-created schedules. Inspect actual schedules in the maintenance API (`GET /maintenance/schedules`) or Temporal UI. The API serves requests only; it no longer starts periodic scan timers.

The scheduler reuses its PostgreSQL lease transaction, deterministic Lead workflow identity, post-lease cancellation and global/Project hold checks. Explicit `POST /scheduler/evaluate` and concurrent ticks use the same lease path. A Lead may record its own admission before the start acknowledgement; the scheduler accepts the same execution and token without adding a second start event. Ambiguous Temporal start or cancellation-race responses retain the lease and dispatch intent and record a durable `dispatch-uncertain` scheduler event. Before lease expiry is reclaimed, the next tick checks Temporal for the deterministic workflow and adopts only an execution whose memo proves the original exact lease token. A terminal exact execution is settled; a missing exact execution is eligible for the ordinary lease path under current holds. An unknown probe aborts the tick before resetting leases. No new Lead is launched merely to reconcile an already-accepted workflow, and holds are not changed by reconciliation. Production does not enable simulated dispatch. The maintenance role receives only the missing operation-specific database grants; it never gets owner or control-writer membership.

## Alert outbox and delivery evidence

An incident is keyed by Task reference, Run, exact Temporal execution, workflow, step and activity. A PostgreSQL transaction serializes each observation, reevaluates suppression against persisted state, and reserves an immutable notification identified by incident ID and alert ordinal. Re-stalls, escalation and legitimate repeats after the suppression window have distinct references. Reserving and claiming are committed **before** calling n8n. Replicas claim pending rows atomically, not by holding a DB transaction over external I/O.

* `pending`: reserved but not delivered; a definite rejection is retried by a later stuck-work tick after a 30-second backoff. If the incident recovers first, pending alerts become `cancelled` without sending obsolete warnings.
* `delivering`: a worker exclusively claimed the alert and is making the external request.
* `delivered`: the delivery gateway acknowledged successful acceptance.
* `uncertain`: an ambiguous result, lost response or interrupted worker after a committed claim. Claims left by a killed worker become uncertain after two minutes. Do not resend automatically, because Slack may already show the message. A late acknowledgement of the same claim may still settle it.
* `cancelled`: never-delivered pending alert became obsolete on recovery.

The managed n8n workflow emits HTTP 422 only for definite Slack rejection codes, 204 for confirmed Slack success, and 502 on uncertain Slack failures. A transport timeout or other ambiguous response is never a definite rejection. Update the imported n8n Slack delivery workflow during the rollout. Every stuck-work DM includes the stable **Alert reference** (notification UUID) so a supervisor can identify the exact message in Slack; the reference is not a credential.

The authenticated `GET /runs/:jiraKey/:run/stuck-work` response includes notification references, states, attempts and reconciliation evidence, but no recipient/payload. For an `uncertain` reference, a freshly authenticated Project administrator checks Slack for that reference and uses:

`POST /runs/:jiraKey/:run/stuck-work/notifications/:notificationId/reconcile`

with `{"delivered":true,"reason":"Found the exact Alert reference in Slack"}`, or `{"delivered":false,"reason":"Confirmed the gateway did not send this reference"}` only when non-delivery is positively established. A confirmed non-delivery returns to pending if the same incident is active, otherwise cancelled. The verified actor, reason and time are retained. No speculative retry based merely on an absent message or a lost response. The endpoint is Project-scoped, requires admin authorization / fresh user authentication, and uses normal CSRF controls.

The outbox provides one reservation and one active delivery claim per event even across replicas/restarts. A distributed database-to-Slack send cannot be proven exactly-once after a lost acknowledgement without an idempotent receiver; the uncertain state deliberately prevents blind double-send and preserves operator-reconcilable evidence. Offline acceptance uses synthetic delivery endpoints; live Slack is not invoked. Row reservations and claim state are included in normal PostgreSQL backups.

Scheduler dispatch and stuck-work observation/delivery attempts reuse the existing Run-correlated best-effort OTLP telemetry. For scheduler admission the maintenance workflow/execution IDs are real; the Task reference and Project are recorded without fabricating a permanent Task ID. Stuck-work events use observed Lead execution IDs. Logs contain workflow/execution/activity identifiers, counts and durations, not Slack credentials, response bodies or alert payloads. No model usage or cost is generated.

## Safe upgrade

Stop old API replicas (which still had timer-based scans and send-before-reserve code) before starting the new maintenance worker. Apply migration 057 through the isolated migrate service; deploy the new API, maintenance worker and updated n8n workflow together. Do not run the old API timers concurrently with the new scheduled scan. Check both schedules, a deliberately held Project, and any uncertain alerts before enabling normal production intake. This is an operational procedure, not an automatic deployment.
