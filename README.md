# Project Commander Erwin (PC Erwin)

> **Status: Under Development** — This project is currently in the design and early development phase. Specifications, architecture, and roadmap details are subject to change.

## Overview & Purpose

**Project Commander Erwin (PC Erwin)** is an AI agent orchestration environment designed to run the software development life cycle (SDLC) across multiple projects.

Its goal is to let engineers act as supervisors rather than manually driving every step of delivery. A deterministic central orchestrator manages tasks from Jira intake to merge, deploy, and close, while headless coding agents handle planning, implementation, verification, and independent review—keeping human supervision low-cost, auditable, and safe.

### Core Approach

- **Deterministic Control Plane:** Temporal serves as the single orchestrator and source of truth (one workflow per task), with Jira for human visibility and n8n limited to edge webhooks and notifications.
- **Structured Lifecycle & Gates:** Tasks move through intake, triage, a clarity gate, read-only planning, sandboxed TDD implementation, CI verification, cross-provider independent review, and mandatory human approval before merge.
- **Cost & Quota Discipline:** Tiered LLM routing with automatic escalation, hierarchical budgets (global → project → task → step), and provider quota awareness.
- **Auditable Memory & Learning:** Code-only append-only event logging, single-writer memory consolidation, and post-merge retros that turn recurring lessons into rules and skills.

## Plan

Development follows a vertical-slice principle: **start with a single task, end-to-end, with a single agent**, and build each phase on the event log and metrics of the previous one.

| Phase | Focus | Summary |
| --- | --- | --- |
| **Phase 0** | Freeze Contracts | Define the ACP adapter protocol, append-only event schema, repository standards, role/skill templates, and permission policies. |
| **Phase 1** | Skeleton | Build the deterministic 11-step Temporal workflow with stub activities, Postgres event log, n8n Jira intake, rule-based triage/routing, and kill switch. |
| **Phase 2** | Single Agent, Single Repo | Connect the headless implementer agent in isolated worktrees/sandboxes with per-repo environment config, budget reservations, and security guardrails. |
| **Phase 3** | Plan → Implement → Verify | Add the clarity gate, read-only planner, native vs. subagent execution (Temporal child workflows), CI retry/escalation loops, and step checkpoints. |
| **Phase 4** | Independent Review & Human Gate | Add a fresh-session, cross-provider read-only reviewer, severity-graded findings, and human merge approval via n8n and T3 Code. |
| **Phase 5** | Observability & Routing | Ship the dashboard (human queue, budgets, provider quotas, cost per merged PR), alerts, and data-driven monthly routing scorecards. |
| **Phase 6** | Memory & Retro | Introduce worker memory proposals, single-writer consolidation into git-versioned memory, post-merge retro analysis, and scheduled maintenance. |
| **Phase 7** | Triggers & Goal Workflows | Add declarative event/schedule automations (e.g., CI failure fixes, dependency updates, stale PR cleanup) and epic-level goal workflows. |
| **Phase 8** | Expansion *(Optional)* | Graduate decision points from rule tables to JEV after retrospective evaluation, add extra worker adapters (e.g., Devin Cloud, OpenHands), and add a persistent cockpit host. |

## Documentation

- [Run a simulated Task locally](docs/local-simulation.md) — Compose startup, PostgreSQL timeline, budget reservations, smoke check, and worker-restart replay.
- [Production installation and credential isolation](docs/production-installation.md) — `compose.production.yaml`, mandatory secrets, real GitHub endpoints, production Temporal setup, and legacy credential rotation.
- [Register the pilot project](docs/pilot-registration.md) — Local setup and GitHub/Jira readiness checks.
- [Enable Jira intake](docs/jira-intake.md) — Signed n8n webhook, Run identity and Jira status projection.
- [Validate agent connections through ACP](docs/agent-connection-validation.md) — Dated Claude Code/Codex capability checks with a harmless sample session.
- [Run offline Integration Test Lab readiness fixtures](docs/test-lab.md) — operator-owned disposable VM, pinned artifacts, redacted evidence, and no live delivery.
- [Run isolated project builds](docs/isolated-build.md) — Reusable worktrees, sandboxed setup/build commands, network and credential restrictions, and evidence records.
- [Stage 1 Task triage](docs/stage-1-triage.md) — Pinned rule/skill/prompt/routing versions, risk triggers, execution-mode reassessment and retrospective decision log.
- [Clarity gate and Task planning](docs/clarity-task-planning.md) — readiness decisions, Slack grilling, constrained Claude Code plans and risk plan approval.
- [Acceptance Test writer](docs/acceptance-test-writer.md) — exact-revision approval, scoped independent tests, immutable failing evidence and risk-only lifecycle ordering.
- [Native implementation pilot](docs/native-implementation.md) — red/green TDD checkpoints, role permissions, dependency approval, budget settlement and traceable PR evidence.
- [Subagent child execution](docs/subagent-execution.md) — Temporal child workflow scheduling, independent retries, write serialization, risky subtask review and parent-budget evidence.
- [CI verification loop](docs/verification-loop.md) — stale-result filtering, transient retries, same-Run correction handoffs, effort escalation and three-round Blocked evidence.
- [Master CI](docs/master-ci.md) — required check, branch configuration and database-disconnect behavior.
- [Resolve agent assignments](docs/agent-assignments.md) — executable decision-table assignments, project inheritance, verified PR approval, Run pinning and pinned agent execution.
- [Monthly role scorecards](docs/role-scorecards.md) — cost and quality by role, Tier and model, Stage 1 agreement, and human-approved routing proposals.
- [Project Brief](docs/PC%20Erwin.md) — full scope, architecture, task lifecycle, roles, routing, budget, memory, and operations.
- [Architecture Decision Records (ADRs)](docs/architecture/) — rationale behind key system design decisions.
- [Detailed Roadmap (TR)](docs/02-pc-erwin-yol-haritasi.md) — phase-by-phase breakdown, exit criteria, and estimated timeline.
