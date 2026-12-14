# ADR-0008: Agent-created tasks

- Status: Accepted
- Date: 2026-12-01 (approval rule and label name 2026-12-03)

## Context

Agents may discover work outside their task. Without rules they either widen the current PR or lose the finding. The notes also had rejections "trigger new task delegation", which would multiply tasks for the same work.

## Decision

- Agents create a task only for: out-of-scope findings, splitting a task that exceeds its budget or scope, missing prerequisites/blockers, and non-blocking reviewer findings.
- Never to extend their own budget, redo the same work, or do work inside the current acceptance criteria. Rejections return to the implement step in the same workflow.
- Search for a similar task first. Create it in Awaiting Human with the `disengaged` label; the Lead is informed and n8n notifies the user.
- A human approves by removing `disengaged` and moving the task to Ready.

## Consequences

- PRs stay small and in scope; findings are not lost.
- Agents cannot start work on their own initiative.
