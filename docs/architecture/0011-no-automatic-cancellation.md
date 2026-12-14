# ADR-0011: No automatic cancellation; kill switch cancels

- Status: Accepted
- Date: 2026-12-14

## Context

Tasks waiting on a human (grilling answers, plan or PR approval, agent-created task approval) can wait indefinitely. An alert after 24 hours existed but nothing after it. A proposal to auto-cancel after 7 days was considered. Separately, the kill switch needed a defined effect: pause or cancel.

## Decision

- Reminders: the first at 24 hours, then every 7 days, indefinitely.
- No automatic process ever cancels a task. Only a human cancels.
- The kill switch **cancels** all workflows (not pause); the cleanup rule applies to them. Work is restarted with the restart commands (continue from step, restart from plan).

## Consequences

- No work is lost silently; the human queue may grow and is surfaced as the dashboard's main metric.
- After a kill switch, recovery is deliberate and per task.
