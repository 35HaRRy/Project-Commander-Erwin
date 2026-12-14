# Run a simulated Task locally

The local stack contains PostgreSQL, Temporal, a TypeScript worker, a Fastify API, and n8n. The Fastify API is a stand-in for Jira intake. n8n starts at the edge but has no configured workflow and is not involved in the Run. The simulation never calls Jira, GitHub, model providers, Slack, or a deployment target; even human approval and merge are simulated.

## Start and smoke-test the stack

Install Docker with Compose v2 and Node.js 24 or later. From the repository root:

```sh
docker compose up --build --wait
docker compose ps
npm test
```

The smoke check uses a fresh synthetic Jira key, submits two concurrent requests for Run 1, and submits another after it finishes. All three resolve to the same Temporal execution. It verifies eleven ordered steps and two events per step, including timings and simulation labels. It then opens Run 2 for the same Task and verifies a separate execution. The check leaves the events in PostgreSQL for inspection.

The API is at `http://127.0.0.1:3000` and n8n is at `http://127.0.0.1:5678`. PostgreSQL and Temporal have no published host ports. The bundled database credentials are for local use only.

## Inspect the timeline

```sh
curl -fsS http://127.0.0.1:3000/simulated-runs \
  -H 'Content-Type: application/json' \
  --data '{"jiraKey":"DEMO-123","run":1}'

curl -fsS http://127.0.0.1:3000/simulated-runs/DEMO-123/1/events
```

Intake returns HTTP 202 with the Jira key, Run number, workflow ID, and Temporal execution ID. The workflow ID is stable per Jira key and Run; duplicate submissions return the existing identity and keep the first scenario. Once an event is recorded, this also works after Temporal expires its history. Poll the timeline until the last event is `close / succeeded`. The API reads PostgreSQL, not Temporal, for this timeline; an empty array means no events have been recorded for that key and Run yet.

Each event has the Task and Run identity, workflow and execution IDs, step name and ordinal, outcome, UTC timestamp, duration in milliseconds for terminal outcomes, and a simulation label and detail. Only the worker writes events. Its database role cannot update, delete, or truncate the table; retries use an insert-on-conflict key that preserves the first start and terminal outcome for a step.

## Rehearse a worker crash and replay

Run this check only on your local simulation stack: it intentionally kills the worker.

```sh
npm run test:replay
```

The check waits until the simulated implementation outcome is visible in PostgreSQL, while the Activity's first attempt is still waiting to acknowledge it. It then forcibly stops the worker with a zero-second timeout, verifies the SIGKILL exit code, and starts the same container. Temporal retries the Activity after the heartbeat timeout. The check proves the implementation Activity completes on attempt two, the workflow keeps its execution ID, all twenty-two events are present without duplicates, and the pre-crash rows are unchanged. It also replays the completed Temporal history against the workflow code and confirms that a separate failed Run does not prevent another Run from finishing.

Run `docker compose down` to stop the services and keep the data. To start with empty local data, run `docker compose down --volumes` before startup. **This deletes the local PostgreSQL, Temporal, and n8n data for this Compose project.**
