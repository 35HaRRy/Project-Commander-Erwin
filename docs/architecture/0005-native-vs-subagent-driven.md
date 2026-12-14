# ADR-0005: Native vs subagent-driven execution

- Status: Accepted
- Date: 2026-12-01

## Context

Two ways to execute a plan: **subagent-driven** (each subtask reviewed individually and all reviewed together at the end) and **native** (one session, independent review only at the end). The SAS vs MAS guidance: prefer a single agent when steps are interdependent, work shares state, or one agent already meets quality, cost and latency goals; use multiple agents when subtasks progress with little synchronization, information splits into focused contexts, or parallel work or separate review addresses a measured bottleneck. Recommendation: start with a strong single-agent baseline.

## Decision

- Subagent-driven if at least one holds: at least 3 independent subtasks; a subtask needs separate context; the task is risk-labelled.
- Native otherwise (at most 2 subtasks, shared files/state, or fits one session).
- When undecided: native.
- Final independent review is mandatory in both modes.
- Subagents run as Temporal child workflows, not inside the session (`subagent-driven-development` is not used in-session).
- Stage 1: rules decide. Stage 2: JEV decides.

## Consequences

- Multi-agent cost is paid only when the work actually splits.
- Subagent failures are retried and logged like any other Temporal work.
