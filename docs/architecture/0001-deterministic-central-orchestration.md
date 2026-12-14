# ADR-0001: Deterministic central orchestration with Temporal

- Status: Accepted
- Date: 2026-11-30 (Lead defined 2026-12-03)

## Context

The initial tool list had overlapping orchestrators: Temporal (flow and waits), LangGraph (reasoning inside a step), T3 Code (thread management), n8n (messaging and approvals) and a "main harness agent" LLM in front of everything. The design principles require idempotency, retries, independent tasks and an append-only log written by code. Several components holding state means state lives in more than one place.

## Decision

- Temporal is the single orchestrator and single source of truth. Each task is a workflow (the **Lead**), each step an activity. The Lead is deterministic code, not an LLM.
- No separate "main harness agent" LLM: the Temporal workflow receives the first request and calls JEV for decisions.
- Jira is the source of work; state flows one way, Temporal → Jira.
- n8n handles edge integrations only, with no business logic.
- Claude Code / Codex / OpenCode run headless in sandboxes.
- T3 Code stays as the human's cockpit. Worktree/sandbox lifecycle is an idempotent Temporal activity.
- LangGraph is not used now; it will be evaluated later for reasoning steps inside processes.
- OpenHands and JEV are deferred to Stage 2.

## Alternatives considered

- **LangGraph as a step-level state machine:** rejected for now; the agent harness already does in-step reasoning, and a third state machine would duplicate state.
- **An LLM orchestrator agent at the center:** rejected; non-deterministic, more expensive, harder to make idempotent.

## Consequences

- Temporal's guarantees (durable state, retries, timers, signals) cover the design principles directly.
- The center costs no tokens and behaves predictably.
- The role names "main-scrum agent", "Lead Agent" and "Orchestrator agent" are retired; the term is **Lead**.
