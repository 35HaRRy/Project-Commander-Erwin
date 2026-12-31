# Run a simulated Task locally

The local stack contains PostgreSQL, Temporal, a TypeScript worker, a Fastify API, a deterministic GitHub API fixture for assignment approval tests, and n8n. The Fastify API is a stand-in for Jira intake. n8n starts at the edge but has no configured workflow and is not involved in the Run. The simulation never calls Jira, real GitHub, model providers, Slack, or a deployment target; even human approval and merge are simulated.

## Start and smoke-test the stack

Install Docker with Compose v2 and Node.js 24 or later. From the repository root:

```sh
# Opt in only for the isolated unsigned Jira edit/recovery fixtures in npm test.
ERWIN_ALLOW_UNSIGNED_JIRA_EDITS=true docker compose up --build --wait
docker compose ps
npm test
```

The smoke check uses a fresh synthetic Jira key, submits two concurrent requests for Run 1, and submits another after it finishes. All three resolve to the same Temporal execution. It verifies eleven ordered steps and two events per step, including timings and simulation labels. It then opens Run 2 for the same Task and verifies a separate execution. The check leaves the events in PostgreSQL for inspection.

For ordinary local use, leave `ERWIN_ALLOW_UNSIGNED_JIRA_EDITS` unset and start with
`docker compose up --build --wait`. The edit fixture requires both explicit development/test mode
and the opt-in flag; production ignores it. See [HTTP/webhook security](http-webhook-security.md).

The API is at `http://127.0.0.1:3000` and n8n is at `http://127.0.0.1:5678`. PostgreSQL and Temporal have no published host ports. The bundled database credentials are for local use only.

Simulated writes (`POST /simulated-runs` and simulated scheduler dispatch payloads) are disabled by default outside the local Compose stack and require explicit opt-in via `PC_ERWIN_ALLOW_SIMULATIONS=true`. Dashboard fixture data and the design baseline view are omitted from production builds (`npm run build:dashboard`) and require explicit build-time opt-in via `PC_ERWIN_ENABLE_DASHBOARD_FIXTURES=true` (used automatically by `scripts/capture-dashboard.mjs` when capturing visual baselines).

## Schema migrations

The one-shot `migrate` service runs `node dist/migrate.js` as the `erwin` database owner after PostgreSQL is healthy, and `worker`, `api`, `maintenance-worker` and `maintenance-api` start only after it exits successfully. It applies every pending `db/NNN-name.sql` file in filename order, one transaction per file, and records each in `schema_migrations` with its SHA-256 checksum and applied time. Re-running it changes nothing. The application roles get no DDL rights and no access to `schema_migrations`.

The run stops with a non-zero exit, and the dependent services stay down, when a migration fails or when an already-applied file was edited or removed. Add a new numbered file instead of editing an applied one, and leave `BEGIN`/`COMMIT` out of it because the runner already wraps each file in a transaction. `docker compose logs migrate` shows what was applied or what stopped it.

Volumes created before this service existed were initialized through `/docker-entrypoint-initdb.d/`. On its first run against such a volume, `migrate` records the files whose objects already exist as applied, then applies the rest, without deleting data. No manual `psql` step is needed after pulling new migrations: `docker compose up --build --wait` applies them.

On a fresh volume, `GET /agent-assignment-decision-table` initially reports `setupRequired: true` because no subscription accounts are connected. `npm test` first connects the fake Claude Code and Codex adapters as local test subscriptions; manual smoke testing should either do the same through `POST /subscription-accounts` or expect assignment validation to fail closed.

## Inspect the timeline

```sh
curl -fsS http://127.0.0.1:3000/simulated-runs \
  -H 'Content-Type: application/json' \
  --data '{"jiraKey":"DEMO-123","run":1}'

curl -fsS http://127.0.0.1:3000/simulated-runs/DEMO-123/1/events
```

Intake returns HTTP 202 with the Jira key, Run number, workflow ID, and Temporal execution ID. The workflow ID is stable per Jira key and Run; duplicate submissions return the existing identity and keep the first scenario. Once an event is recorded, this also works after Temporal expires its history. Poll the timeline until the last event is `close / succeeded`. The API reads PostgreSQL, not Temporal, for this timeline; an empty array means no events have been recorded for that key and Run yet.

Each event has the Task and Run identity, workflow and execution IDs, step name and ordinal, outcome, UTC timestamp, duration in milliseconds for terminal outcomes, and a simulation label and detail. Only the worker writes events. Its database role cannot update, delete, or truncate the table; retries use an insert-on-conflict key that preserves the first start and terminal outcome for a step.

## Inspect the Task budget

Every simulated step is wrapped in a budget reservation before dispatch and a settlement after the step succeeds or fails. Costs are API-equivalent micro-USD amounts (one million micro-USD = one USD), calculated as estimated or actual token use multiplied by the configured per-million-token list price. A retry reuses the first reservation; settlement is idempotent, and the unspent remainder is released exactly once. The resulting Task balance is available while or after the Run:

```sh
curl -fsS http://127.0.0.1:3000/tasks/DEMO-123/budget
```

The response shows the task, project and global ceilings, reserved and spent micro-USD, committed total, 80% warning state, per-step reservations, recorded budget decisions, and historical 80% warnings. A Task-level shortfall blocks dispatch until the supervisor explicitly approves or refuses an increase through the human-decision path; parent project/global ceilings remain hard limits. Simulation input may override ceilings, token usage, price, the approval evidence link and the requested approval increase under the optional `budget` field. When actual usage is configured, the amount reserved covers the larger of the estimate and that known actual usage so parent ceilings cannot be exceeded by a declared cost; each reservation reports `estimatedCostMicros` separately from `reservedCostMicros` and settled `actualCostMicros`. The defaults are deliberately small simulated values and do not represent a real provider invoice.

## Cancel a Run or stop all workflows

Cancel one active Run with a human actor and optional reason:

```sh
curl -fsS http://127.0.0.1:3000/runs/DEMO-123/1/cancel \
  -H 'Content-Type: application/json' \
  --data '{"actor":"operator@example.com","reason":"stop this Run only"}'
```

The request returns HTTP 202 after Temporal accepts cancellation, or HTTP 200 when the same Run was already cancelled; repeating it does not replace the first actor or cleanup record. The same endpoint cancels a waiting Jira intake workflow when no Lead workflow exists yet. `GET /runs/DEMO-123/1/cancellation` returns the actor, scope, reason, cleanup completion time, recovery state, and artifact records. Cancellation during active execution, before the first step event, or while waiting for a human decision stops later steps. Open budget reservations are settled at the configured partial failed-work cost, and the timeline records a `cancelled` terminal event for the current step or the first step that never started.

The kill switch is deliberately explicit and cancels every active Lead or Jira intake workflow, including a just-dispatched Run whose first step event is not visible yet. Repeating the same `Idempotency-Key` reuses one audit record:

```sh
curl -fsS http://127.0.0.1:3000/kill-switch \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: incident-2026-01-01' \
  --data '{"actor":"ops@example.com","confirmation":"cancel-all-active-workflows","reason":"incident response"}'
```

Cancelling one Run prevents that same Run from being dispatched again; a later Run for the same Task remains a deliberate operator choice. After a kill switch, a Task cannot dispatch a later Run until a human deliberately recovers that Task. Recovery is per Task, so recovering one Task does not unlock another:

```sh
curl -fsS http://127.0.0.1:3000/tasks/DEMO-123/recover \
  -H 'Content-Type: application/json' \
  --data '{"actor":"ops@example.com","reason":"incident contained"}'
```

The artifact registry records worktrees, branches, and open pull requests associated with a Run. Cancellation or failure marks every active artifact for human cleanup, keeps the original `detail` immutable as evidence, writes cleanup metadata separately, and leaves already cleaned or marked rows unchanged. The isolated-build command registers its implementation worktree when `DATABASE_URL` is configured. Stage 1 simulations do not create real implementation branches or pull requests yet; implementer activities register those artifacts in this table as later stages create them.

## Rehearse a worker crash and replay

Run this check only on your local simulation stack: it intentionally kills the worker.

```sh
npm run test:replay
```

The check waits until the simulated implementation outcome is visible in PostgreSQL, while the Activity's first attempt is still waiting to acknowledge it. It then forcibly stops the worker with a zero-second timeout, verifies the SIGKILL exit code, and starts the same container. Temporal retries the Activity after the heartbeat timeout. The check proves the implementation Activity completes on attempt two, the workflow keeps its execution ID, all twenty-two events are present without duplicates, and the pre-crash rows are unchanged. It also replays the completed Temporal history against the workflow code and confirms that a separate failed Run does not prevent another Run from finishing.

Run `docker compose down` to stop the services and keep the data. To start with empty local data, run `docker compose down --volumes` before startup. **This deletes the local PostgreSQL, Temporal, and n8n data for this Compose project.**
