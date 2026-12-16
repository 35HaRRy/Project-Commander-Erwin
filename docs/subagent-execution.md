# Subagent child execution

When execution-mode reassessment selects `subagent-driven`, the Lead no longer uses the ordinary simulated implement step. It prepares a deterministic schedule from the approved plan and starts one Temporal child workflow for every subtask. Native work remains on the existing single-session path and produces no child evidence.

## Scheduling and parent budget

The implement-step budget reservation is the parent budget. The scheduler validates that it is positive, divides it across the planned children and stores both the cap and allocation. Child allocations are positive and their sum never exceeds the parent reservation. The evidence endpoint reports the same reservation amount as the implement row in the budget ledger. When the implement step settles, its recorded actual cost is at least the sum of recorded child actual costs so parent evidence never contradicts child evidence.

Dependencies always run in a later group than the subtasks they depend on. Independent subtasks in the same group are started in parallel. Overlapping writes are never in one group; overlap detection covers identical or nested file paths, overlapping module prefixes and files inside a declared module. Module and file scopes are normalized to forward-slash project-relative form before comparison. A read-only subtask that needs a separate context may have an empty write scope; it still runs as a child and never overlaps writes. A small plan whose subtasks share state still reassesses to `native` under ADR-0005, but when another trigger selects `subagent-driven` the overlapping children are serialized.

## Child execution evidence

Migration `db/020-subagent-execution.sql` creates one parent row per Run and one child row per subtask. Each child row records the child workflow identity, write keys, schedule group, estimated and actual allocation, retry count, review state, status, timestamps and detail. Read the combined evidence with:

```text
GET /runs/:jiraKey/:run/subagent-execution
```

The endpoint returns 404 for native Runs and Runs that have not reached child execution. Evidence writes are idempotent across Activity retries. Parent and child rows are inserted atomically; the writer role can update lifecycle state but not the recorded mode, reasons, schedule, write keys or allocations. A child retry updates only that child's row and retry count; sibling children continue independently. The simulation input may name `subagent.transientFailureSubtaskId` to inject one first-attempt transient child Activity failure in local verification. If the Run is cancelled, cancellation cleanup marks a running parent execution and every incomplete child `failed` with the cancellation detail; terminal child evidence is preserved. Schedule insertion is serialized with Run cancellation through the same Run-scoped advisory lock used by budget reservations: if cancellation is already recorded before preparation commits, the parent and child rows start `failed` instead of appearing permanently `running`. Cancellation settlement of an open implement reservation likewise uses at least the sum of completed child actual costs.

Stage 1 child implementation evidence is deterministic simulated evidence. It proves Temporal orchestration, retry, serialization, review ordering and budget accounting before real Implementer composition is added; it does not write repository files or create per-child branches.

## Risky subtask review and final review

When triage marks the Task risk-labelled, every child is marked `requiresReview`. The child workflow records implementation evidence first, then invokes a separate subtask-review Activity. The child cannot reach `succeeded` until that review is `approved`. Non-risky children have `reviewStatus: not-required`.

Independent review remains mandatory after verification in both execution modes. Simulated independent-review evidence names the selected mode and states that the final review is mandatory before any PR decision; lifecycle ordering keeps `independent-review` before `human-approval` for native and subagent-driven Runs.

Apply the migration to an existing local database with:

```bash
docker compose exec -T postgres psql -U erwin -d erwin -v ON_ERROR_STOP=1 -f /docker-entrypoint-initdb.d/020-subagent-execution.sql
```

Fresh Compose volumes apply it automatically because `compose.yaml` mounts `db/020-subagent-execution.sql` into PostgreSQL initialization.
