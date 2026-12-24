# Monthly Role Scorecards and Routing Proposals

PC Erwin generates one role scorecard per UTC calendar month and, when the evidence supports it, one proposal to change the global role assignments ([ADR-0006](architecture/0006-llm-routing-and-escalation.md)). Nothing changes routing without a human-approved pull request.

## Schedule

The maintenance worker registers the Temporal schedule `pc-erwin-role-scorecard-monthly` (`0 6 1 * *`, UTC), which evaluates the previous month. A month that has not ended is rejected. The first successful execution stores the scorecard and its proposal in one transaction; later or concurrent executions for the same month return that stored result. To evaluate an earlier month, call `POST /role-scorecards` with `{"actor": "...", "month": "2026-11"}`.

## What the scorecard compares

Each row is one role, Tier and model. A Run counts in the month it ended, so a merged Run still waiting to close counts later. Unfinished Runs are left out, and so are fully simulated Runs and roles that no model executed.

- **Cost per merged PR:** the role's cost across all its Runs, including failed ones, divided by merged PRs. It is `null` when nothing merged or any Run has no measured cost. A budget settlement counts as measured only when it carries reported tokens; for the Implementer, the USD cost reported by its sessions also counts. A role with any unreported step or session stays unmeasured, because a partial total would understate its cost. Configured estimates do not count.
- **First-pass CI, rework, reviewer findings by severity, escalations:** outcomes of the whole Run, counted on every role that took part. Do not add rows together; use `totals`.
- **Attribution:** a role's work belongs to the Tier and model that started it, even if the Run later escalated. `modelEscalations` counts those Runs. The Run's assignment pin is used when no routing session was recorded.

These are observed results, not a controlled experiment. Tasks differ in difficulty between models, so the reviewer should check that the compared Runs are similar.

## When a change is proposed

For each role, the current model and an executable alternative both need at least 5 merged PRs with measured cost and first-pass CI. The alternative must have no worse first-pass CI, rework, escalations, model escalations or critical/major findings per Run, and must also show one of these:

- cost per merged PR at least 10% lower;
- first-pass CI at least 10 percentage points higher, at no more than 10% higher cost.

The combined change must pass the same validation as any other [assignment change](agent-assignments.md), including every active project override. `routingReview` records the decision, reasons and evidence for every role.

## Review and activation

1. Read `GET /role-scorecards/<month>`. The proposal contains the evidence and an `approvalArtifact`.
2. Open a pull request that adds the artifact's exact `content` at its `path`.
3. Submit it with `POST /routing-proposals/<proposalId>/submit` and `{"actor": "...", "pullRequest": {"url": "...", "number": 123}}`. This creates a `pending-approval` assignment change with the same id. Submission and activation both return `409` if the global routing changed since the proposal was generated.
4. After a human approves the pull request, activate it with `POST /agent-assignment-changes/<proposalId>/activate`.

Only Runs that start after activation use the new assignment. Existing Runs keep their pins.

## Stage 1 agreement

`stage1Agreement` reports how often another evaluator, such as JEV, matched the logged Stage 1 decision, for `risk-classification`, `clarity-gate`, `execution-mode`, `tier-routing` and `execution-mode-reassessment`. A decision point without data reports `no-comparison-data`. `meetsThreshold` marks at least 90% agreement ([ADR-0002](architecture/0002-rules-first-then-jev.md)). It is information only: Stage 1 rules keep making every decision.

Record a comparison with `POST /runs/<JIRA-KEY>/<RUN>/decision-comparisons`:

```json
{
  "actor": "operator@example.test",
  "decisionPoint": "tier-routing",
  "evaluator": "jev",
  "evaluatorVersion": "2026-11",
  "outcome": { "tier": "mid", "effort": "medium", "model": "Sonnet" }
}
```

The outcome fields are `isRisky` for risk classification, `status` for the clarity gate, and `mode` for both execution-mode points. Agreement requires every field to match. Record comparisons before the month's scorecard is generated, because a stored scorecard does not change.

## Existing databases

Fresh volumes apply the migration automatically. For an existing local database:

```sh
docker compose up -d --wait postgres
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U erwin -d erwin \
  -f /docker-entrypoint-initdb.d/036-role-scorecards.sql
```

Run the checks with `npm run test:role-scorecard`.
