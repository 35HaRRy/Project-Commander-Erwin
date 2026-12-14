# Stage 1 Task triage and version pinning

Stage 1 triage evaluates every Task deterministically using pinned rule, skill, prompt and routing tables ([ADR-0002](architecture/0002-rules-first-then-jev.md), [ADR-0004](architecture/0004-task-lifecycle-and-gates.md), [ADR-0005](architecture/0005-native-vs-subagent-driven.md), [ADR-0006](architecture/0006-llm-routing-and-escalation.md)).

## Decision rules

- **Risk classification:** checks Task title, description, labels and affected paths against all five triggers from the [project brief](PC%20Erwin.md) (`authorization`, `payments`, `data-deletion-migration`, `ci-deploy-infra`, `secret-files`). Existing human `risk` labels are always preserved even when no automated trigger matches. Risk-labelled Tasks require human plan approval and a test writer.
- **Execution mode:** provisionally set to `subagent-driven` for risk-labelled Tasks and `native` otherwise. When the plan is available, execution mode is reassessed against the Run's pinned rules (`risk-labelled`, at least 3 independent subtasks with disjoint files/modules and no dependencies, or a subtask requiring a separate context).
- **Tier, model and effort:** maps work type to `cheap` (`low`), `mid` (`medium`), or `top` (`high`) and selects the first candidate permitted by the project's provider allowlist. Confidential projects exclude free models; when no cheap-tier model is eligible, work falls back to the `mid` tier.

## Version pinning and retrospective log

When a Run enters triage, the worker pins the active rule, skill, prompt and routing versions together with the canonical SHA-256 hash and immutable JSON snapshot in `run_pinned_versions`. Every `triage` and `execution-mode-reassessment` evaluation logs its normalized inputs, structured outcome, reasons and pinned versions to `triage_decisions`. Both tables are append-only for `event_writer`.

An active Run always uses its pinned snapshot for retries and plan-time reassessment. Updating the Stage 1 bundle (via `STAGE1_BUNDLE_PATH` on the worker) affects only new Runs.

For an existing local simulation database, apply the new table migration before starting the updated stack:

```sh
docker compose up -d --wait postgres
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U erwin -d erwin \
  -f /docker-entrypoint-initdb.d/003-triage-decisions.sql
```

## Inspecting a Run's triage

Start a simulated Run with optional `task` and `plan` fields on `POST /simulated-runs`, then inspect the pinned versions and logged decisions:

```sh
curl -s http://127.0.0.1:3000/runs/DEMO-1/1/triage | jq .
```

Run the unit and integration checks:

```sh
npm run typecheck
npm run lint
npm run test:triage
```
