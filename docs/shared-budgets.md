# Shared Budgets Across Projects

PC Erwin enforces hierarchical API-equivalent budgets (`global -> project -> task -> step`) across concurrent reservations from multiple projects (ADR-0009, brief §6.2).

See [Review existing budgets](project-lifecycle.md#review-existing-budgets) before applying registered limits to existing accounts.

## Unit and Billing Modes

- All usage is charged in integer micro-USD at API list price (`tokens * list price`), regardless of whether the work ran via `subscription` or `api` access.
- Reservations and settlements record `billing_mode` (`subscription` or `api`), optional provider/model, and token counts, and maintain separate `subscription_spent_micros` and `api_spent_micros` counters alongside `spent_micros`.

## Ceilings, 10-15% Buffer, and 80% Warning

- **Step ceiling (`stepCeilingMicros`)**: rejects any single step reservation above the configured step limit (`blockedScope: 'step'`).
- **Task ceiling (`taskCeilingMicros`)**: hard stop requiring explicit human approval to increase (`status: 'approval-required'`). An explicit input constrains a new Task account when created. For an existing managed Task, the locked, operator-approved account ceiling plus approved increases governs subsequent reservations across Runs; stale inputs do not create a separate Run ceiling or extra Task-wide approval. Project/global and step guards remain in force.
- **Project ceiling and buffer**: configurable `bufferPercent` between `10` and `15` (default `10`). At 80% committed, a `warning` event is emitted. Once the reserve buffer is reached (`committed > ceiling - buffer`), new Tasks for that project are blocked (`buffer-blocked`), while other projects sharing the same global account continue and running Tasks/steps finish.
- **Global ceiling and buffer**: once the global reserve buffer or 100% ceiling is reached, no new work starts across any project; already-reserved running steps finish and settle.

## Once-Only Release and Observable Monthly Reset

- Reservations lock accounts root-to-leaf (`global -> project -> task`) with `FOR UPDATE` so concurrent reservations across projects serialize without deadlocks.
- Settlement (`POST /budgets/reservations/:reservationId/settle`) releases unused reservation exactly once; duplicate calls (including across process restarts) return `status: 'duplicate'` without modifying balances or emitting extra release events.
- Monthly reset (`POST /budgets/resets`) is idempotent per `(globalAccountId, nextPeriod)` via `budget_monthly_resets`, preserves active `reserved_micros` for running steps, resets period spend counters, and records closed-period usage snapshots in `budget_period_usage_snapshots`.

## Initial Ceilings and Tuning Records

- Each account preserves its immutable `initial_ceiling_micros` alongside current `ceiling_micros`, `buffer_percent`, `peak_committed_micros`, and per-mode spend (`subscription_spent_micros`, `api_spent_micros`).
- `GET /budgets/overview?globalAccountId=<id>` returns live account balances, `newTasksAllowed`, recorded monthly resets, and historical `tuningSnapshots` (including warning and block counts) for tuning ceilings after the first month's data.

### Model-call evidence and active holds

Model accounting is not driven by OTLP. A budgeted Planner, Implementer, Test Writer or Reviewer ACP
prompt creates a durable, Run/step/attempt-bound accounting row before dispatch. The server stores
only numeric measurements, the selected model/adapter, timestamps and a generated call identifier.
Provider log spans and cumulative ACP context samples cannot add charges. Terminal directional
token counts use the price verified in the routing catalogue at dispatch. Local prompt/response byte
estimates are explicitly marked and do not cover invisible provider context; where measurements or
a verified price are absent, settlement conservatively consumes the step reservation. No live model
pricing or subscription eligibility is established by these fixtures.

A reservation carries `costSource` and `additionalPaidMicros`; the existing account counters keep
API-equivalent spend and additional API expenditure separate. For legacy/synthetic reservations
the settle endpoint accepts explicit `evidenceSource`: reservation, local-estimate, actual-tokens,
or provider-cost (externally verified equivalent USD expressed as integer micro-USD). Stronger
evidence replaces, rather than adds to, the previous charge, including after a monthly reset.
For native model calls use `POST /budgets/reservations/:reservationId/model-calls/:callId/evidence`
with the actual evidence and its source; actual-token evidence uses the dispatch-time verified price.
A repeated or lower-ranked observation is ignored. Do not use cumulative context/token samples or
subscription invoice totals as equivalent cost evidence. Provider-specific final cost/usage semantics
remain to be validated in an authorized live adapter pilot.

New budget-block recovery checkpoints include the scope, effective ceiling, and estimated UTC reset
time for renewable parent limits. The dashboard's authenticated Waits inspector and signed Slack
interactions allow explicit 25% or custom Task-only increases (never silently rounded up to a larger
approval), a 15-minute reminder, reset wait for a renewable parent, replan, or cancellation. Fixed Task
and step limits do not reset. An approved amount may be insufficient; admission is checked again.
The existing provider capacity path continues to own provider-specific quota windows.
