# Task scheduling across projects

The scheduler queues ready Jira Tasks and starts their deterministic Lead workflows only when Jira blockers, planner module conflicts, and concurrency limits allow. The API service evaluates the queue every `SCHEDULER_POLL_MS` milliseconds (default 5000); `POST /scheduler/evaluate` remains available for explicit reconciliation. It is a control-plane capability: Jira remains the source of work and the workflow remains the source of execution progress.

## Ordering and eligibility

Queued work is ordered by Jira priority (`highest` first, `lowest` last), then by queue age. A queued Task is eligible only when all of these hold:

- `readyAt` has passed.
- Every key in `blockedBy` is recorded as `done`; a scheduler Task that completed also satisfies a same-key blocker. Signed Jira issue webhooks refresh this state automatically, and `POST /scheduler/blockers/:jiraKey` is the manual reconciliation path.
- Active leased or running Tasks do not overlap any planner module. Module overlap is hierarchical and crosses project boundaries because two Jira projects can share a module: `src/api` conflicts with `src/api/routes` but not with `src/worker`. Independent modules still run together.
- Global, project, and module active counts are below their configured limits.

Changing the planner file list updates the queued Task and re-evaluates it on the next scheduling pass. Terminal Tasks do not re-enter the queue.

## Capacity lifecycle

Scheduling is a lease, then a dispatch, then a running execution:

1. `POST /scheduler/evaluate` atomically leases eligible rows under a PostgreSQL transaction and advisory lock.
2. The API dispatches the leased payload. For `simulated` dispatches the lease token and authoritative `plannedFiles` are passed to the Lead workflow, which records the start inside the workflow and releases capacity in a non-cancellable terminal step.
3. Completion, failure, and cancellation all call the idempotent scheduler finish operation. The first active-to-terminal transition emits exactly one `capacity-released` event; duplicate finish retries and repeated cancellation cleanup do not release capacity again.
4. If dispatch fails transiently, the lease is aborted and the Task returns to the queue. Expired leases are re-queued before new eligibility is calculated. A permanently undispatchable payload or a duplicate Lead that does not own the current lease finishes as `failed` and releases capacity instead of starving later work.

A stale workflow carrying an old lease token cannot release capacity owned by a newer lease. Scheduler-started Leads also carry the lease token in Temporal memo so a duplicate start is adopted only when it is active and owns the same lease.

## Configuration and calibration

Migration `db/016-task-scheduling.sql` seeds the starting values:

| Scope | Key | Starting limit |
| --- | --- | ---: |
| global | default | 2 |
| project | default | 1 |
| module | default | 1 |

Configure limits with `PUT /scheduler/config`:

```json
{ "scope": "project", "key": "ERWIN", "limit": 2, "actor": "operations" }
```

`key` may be omitted for the default for that scope. A module key also applies to descendants (`src` governs `src/api` unless a longer matching key is configured).

`GET /scheduler/metrics` returns the recorded queue times for started work, including count, average, oldest, and latest start time. These values are calibration data for changing the seeded limits after observing real queue times.

## HTTP API

All routes are registered on the Fastify control plane:

- `POST /scheduler/tasks` enqueues a Task; repeating the same Run is idempotent.
- `POST /scheduler/tasks/:jiraKey/:run/plan` replaces a queued Task's planner files for re-evaluation. `plannedFiles` is authoritative for implementation scope; when a subtask fixture names files, they must stay within that reservation or the same request must include a compatible replacement `payload`.
- `POST /scheduler/blockers/:jiraKey` records blocker status.
- `POST /scheduler/evaluate` leases eligible work and starts executions.
- `POST /scheduler/tasks/:jiraKey/:run/finish` is the operator/manual completion path after the Lead is terminal or missing; it returns 409 while that Lead is active, so cancel or wait first.
- `GET /scheduler/tasks/:jiraKey/:run` returns the Task; `GET /scheduler/events` returns scheduler events.
- `GET /scheduler/config` and `GET /scheduler/metrics` expose configuration and calibration state.

A simulated enqueue request names the reservation and the same dispatch input shape as the existing simulated Run endpoint:

```json
{
  "jiraKey": "ERWIN-1",
  "run": 1,
  "projectKey": "ERWIN",
  "priority": "high",
  "readyAt": "2026-12-15T10:00:00.000Z",
  "plannedFiles": ["src/api/scheduler.ts"],
  "payload": {
    "dispatch": {
      "type": "simulated",
      "input": {
        "jiraKey": "ERWIN-1",
        "run": 1,
        "scenario": "success"
      }
    }
  }
}
```

The dispatch input must match the queued Run. `plannedFiles` must contain at least one project-relative file and is authoritative: triage assesses those files, the simulated Planner uses them instead of its synthetic fallback, and a Claude Planner is instructed and validated to return exactly those intended files. Production dispatch is internal to the control plane; no external Jira credential is introduced by this migration.

## Applying migration 016 to an existing Compose volume

Fresh Compose volumes apply `db/016-task-scheduling.sql` automatically. For an existing volume, recreate the PostgreSQL service with the new mount and apply the idempotent migration once before starting the upgraded API:

```sh
docker compose up -d postgres
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U erwin -d erwin \
  -f /docker-entrypoint-initdb.d/016-task-scheduling.sql
docker compose up -d
```

Until that migration is applied, `/health` correctly reports the API as unhealthy because the scheduler control plane cannot use its tables.

## Local validation

Use a fresh volume when validating migrations because PostgreSQL initdb scripts run only for a new data volume:

```sh
docker compose down --volumes
docker compose up --build --wait
npm run test:scheduler
```

The compose test runs inside the worker container against PostgreSQL. It verifies independent projects leasing together, persisted configuration, duplicate dispatch idempotency, concurrent duplicate terminal writes, and exactly one capacity-release event.
