# Task and PR Outcome Reporting

PC Erwin produces traceable Run, Task, and cross-project outcome reports directly from the append-only PostgreSQL event history without double counting.

## Coverage

Each Run report (`GET /reports/runs/:jiraKey/:run`) covers every field defined in the project brief (§8.3 Monitoring):

- **Task statistics:** `jiraKey`, `run`, `project`, `type`, `risk`, `riskLabel`, `mode`, `tier`, `model`, `effort`, `start`, `end`, `durationMs`, `tokens` (`inputTokens`, `outputTokens`, `totalTokens`), `costMicros`, `retries`, `reviewRounds`, `ciPassedFirstTime`, `humanInterventions`, `outcome` (`merged`, `rejected`, `failed`, `cancelled`, `in-progress`), `failureCategory`, and `memoryProposals`.
- **PR report:** `pullRequest`, `completionTimeMs`, `timePerStep`, `leadTimeMs` (Ready → merge), `agentWorkingTimeMs`, `humanWaitingTimeMs`, `reviewRounds`, `ciRuns`, `ciFailures`, `rework`, `tokens`, `costMicros`, `modelEffortPerStep`, `filesChanged`, `changedFiles`, `linesChanged`, `reviewerFindingsBySeverity`, `humanRejections`, and `escalations`.

## Cross-Project Grouping and Skill Invocations

`GET /reports/outcomes` aggregates across projects (with optional `?project=`, `?jiraKey=`, and `?outcome=` filters) and groups usage, cost, and time by:

- `byProject`
- `byRole`
- `byStep`
- `byModel`
- `byProvider`

Skill invocations are recorded idempotently in `skill_invocation_events` (`POST /runs/:jiraKey/:run/skill-invocations`) and counted by skill (`invocationCount`, `runCount`, `byProject`, `byRole`, `byStep`). Token usage and cost are never attributed to individual skills.

## Reconciliation Without Double Counting

- **Lead events:** deduplicated per `(stepNumber, started|terminal)` across `lead_events_with_archive`.
- **Usage and cost:** settled `step_budget_reservations` are authoritative per `(jiraKey, run, stepNumber)`. `implementation_runs.model_usage` is only used as a step-5 fallback when no settled reservation exists.
- **Human wait and rejections:** deduplicated by `(gate, revision, decisionRound)` across `human_decision_requests`, `human_decisions`, and `pr_approval_runs.rounds`.
- **Reopened Tasks:** `GET /reports/tasks/:jiraKey` isolates every Run by `(jiraKey, run)` and reconciles Task totals against the exact sum of its distinct Runs.
- **Cross-project reconciliation:** every grouping dimension (`byProject`, `byRole`, `byStep`, `byModel`, `byProvider`) reconciles identically to `totals`.
