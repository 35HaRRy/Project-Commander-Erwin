# Project Commander Erwin (PC Erwin) — Project Brief

> Rationale for each decision lives in `docs/architecture/` (ADRs).

## 1. Purpose and scope

PC Erwin is an AI agent orchestration environment that runs the software development life cycle of **multiple projects**. Engineers act as supervisors: agent orchestration does most of the SDLC work for a task, and the system's job is to monitor, review and correct that work (the feedback loop) and to make supervision cheap for the human.

**In scope**
- Taking Tasks from Jira or GitHub Issues through merge, optional deployment and closure. See [production readiness decisions](briefs/production-readiness-decisions.md) for rollout scope.
- Planning, implementing, verifying and independently reviewing code changes.
- Routing work to the right model, provider and effort within a budget.
- Agent memory, retro and continuous improvement.
- Security, error handling, monitoring and the live operation of the system itself.

**Out of scope (for now)**
- OpenHands for very complex development (deferred to Stage 2).
- LangGraph (to be evaluated later for reasoning steps inside processes).
- JEV for decision-making (deferred to Stage 2).

**Design principles** (agentic workflows are a distributed computing problem)
1. Break complex work into small tasks so each context window holds only the task at hand.
2. Treat every task as independent, whether it runs sequentially or concurrently.
3. Agent deployment in a long-running workflow is idempotent.
4. Any task can fail at any time; the workflow handles failure and retries.
5. Every task state, completed or failed, is written to an append-only log that only code (never an agent) writes.
6. Start from a strong single-agent baseline; add agents only for a purpose and measure whether the benefit outweighs coordination cost.

## 2. Glossary

| Term | Meaning |
| --- | --- |
| **Project** | A unit of work with its own repository, access permissions, workspace, budget and provider policy. Each repository belongs to at most one Project. |
| **Issue Tracker** | The single source of Tasks selected for a Project: Jira or GitHub Issues. |
| **Task** | A unit of work represented by a Jira issue of any type or a GitHub issue in the Project's Issue Tracker. |
| **Lead** | The deterministic workflow that runs a Task step by step, dispatches work to agents and updates the Project's Issue Tracker. |
| **Task ID** | Erwin's permanent identifier for a Task across Runs and repository renames. |
| **Task reference** | The current human-readable tracker reference, such as `PROJ-123` or `owner/repo#123`. |
| **Run** | One numbered execution of a Task. A reopened Task starts a new Run when eligible. |
| **Pause Intake** | Prevents new Runs from starting while active Runs continue. |
| **Emergency Pause** | Prevents new Runs from starting and suspends active Runs without cancelling them. |
| **Emergency Stop** | The kill switch. Prevents new Runs from starting and cancels active Runs. |
| **Resume** | Reopens intake and allows paused work to continue or restart. Cancelled Runs stay cancelled. |
| **Stage 1 / Stage 2** | How decision points are made. Stage 1: rule tables and the human. Stage 2: JEV. (Not to be confused with roadmap phases.) |
| **Tier** | Model class in LLM routing: cheap, mid, top. |
| **Risk label** | Marks a task whose change touches authorization, payments, data deletion/migration, CI/deploy/infrastructure configuration, or files containing secrets. Set by triage or by a human. |
| **`disengaged` label** | A task with this label cannot be picked up by agents. |
| **`deploy` label** | The task is deployed after merge. |
| **DoR / DoD** | Definition of Ready / Definition of Done. |
| **Memory proposal** | A suggested memory change written to the event log by a worker; applied only by consolidation. |
| **Claude mod** | A package of skills, agents, hooks and MCP connections used to make sessions more efficient. |

## 3. Architecture and tools

Hierarchical architecture with a central control plane. The center is a deterministic workflow, not an LLM agent. ([ADR-0001](architecture/0001-deterministic-central-orchestration.md))

| Tool | Role |
| --- | --- |
| **Temporal** | The single orchestrator and the single source of truth for state. Each task is a workflow (the Lead); each step is an activity. Manages worktree/sandbox lifecycle as an idempotent activity. |
| **Jira** | Source of work and human visibility. State flows one way, Temporal → Jira. |
| **n8n** | Edge integrations only: Jira webhook → start workflow; notification and approval messages. Contains no business logic. |
| **Claude Code / Codex / OpenCode** | Headless developer agents running in sandboxes. |
| **JEV** | Decision points (triage, whether to grill, execution mode, tier). See §3.1. |
| **T3 Code** | The human's cockpit for watching and intervening in agent threads. |
| **GitHub** | Code hosting, PRs and merge queue. |

**When to use which extension**
- The same instruction pasted a third time → **skill**
- Needs a separate context → **subagent**
- Must happen every time → **hook**
- Will move to another repo → **plugin**

### 3.1 Stage 1 → Stage 2 for decision points

- Stage 1 uses rule tables. Every Stage 1 decision is logged as JEV evaluation data.
- A decision point moves to JEV individually, once JEV agrees with the logged rule and human decisions at least 90% of the time in a retrospective test. ([ADR-0002](architecture/0002-rules-first-then-jev.md))

### 3.2 Standards files

Two layers: global standards in the orchestrator repo, project-specific overrides in each project repo.

- `AGENTS.md` — short entry point with links; `CLAUDE.md` points to it.
- `docs/standards/workflow.md` — DoR, DoD, branch/PR/commit naming, task statuses.
- `docs/standards/coding.md` — only rules a linter cannot enforce.
- `docs/standards/security.md`
- `docs/architecture/` — ADRs.
- `memory/` — semantic memory (global in the orchestrator repo, per project in the project repo).
- `specs/<JIRA-KEY>/` — planner output per task.

Rule: anything a tool can enforce (lint, CI, hook) lives in that tool, not in markdown.

## 4. Task lifecycle

Every transition is written to the append-only event log. ([ADR-0004](architecture/0004-task-lifecycle-and-gates.md))

1. **Intake** — Queue eligible Ready Tasks from the Project's Issue Tracker. `disengaged` always excludes a Task. An additional trigger label is optional per Project. See [intake rules](briefs/production-readiness-decisions.md#task-intake-a4-a5-a6-h1-h2).
2. **Triage** — Type, risk, tier, execution mode. Stage 1: rule table. Stage 2: JEV.
3. **Clarity gate** — DoR check. If something is missing, the user is notified and answers "grill" or "start as is". Grilling questions go to the user via n8n; the workflow waits for the answer (Temporal signal).
4. **Plan** — The read-only planner produces the spec, acceptance criteria and task list in `specs/<JIRA-KEY>/`. For risk-labelled work the plan goes to the human for approval.
5. **Implement** — Worktree + sandbox, TDD. Budget check before every step.
6. **Verify** — CI: tests, lint, security scan. Failure → step 5.
7. **Independent review** — Different provider by default; see [ADR-0013](architecture/0013-single-provider-review.md) for the consent rule. Rejection → step 5.
8. **Human approval** — Approve → merge. Reject → step 5 with the reason.
9. **Merge and deploy** — Through the GitHub merge queue. Deployed if the task has the `deploy` label.
10. **Post-merge** — Change summary, README and related docs updated; retro; memory proposals.
11. **Close** — Metrics record written; Jira task set to Done.

**Loop limit:** the loops at steps 6 and 7 run at most 3 rounds; then the task is escalated to the human.

**Failure:** when a task fails, the Lead marks it Failed and n8n notifies the user. Other workflows continue unaffected.

### 4.1 Task statuses

Jira and the dashboard use the same list.

| Status | Meaning |
| --- | --- |
| Ready | Can be picked up |
| In Progress | An agent is working; the current step (and superpowers skill step) is visible |
| Awaiting Human | Waiting for grilling answers, plan approval, PR approval, or approval of an agent-created task |
| Waiting | Quota or rate limit reached; waiting on a timer |
| Blocked | Budget exceeded or escalated to the human |
| Failed | The task failed |
| Done | Completed |
| Cancelled | Cancelled by a human |

The Lead updates the Jira status from the agent's action, its result, or the superpowers skill step currently running. Each step's output is attached or linked to the task.

### 4.2 Execution mode: native vs subagent-driven

([ADR-0005](architecture/0005-native-vs-subagent-driven.md))

- **Subagent-driven** if at least one holds:
  - The plan has at least 3 independent tasks (different files/modules, none waits on another's output).
  - A task needs a separate context (large research, another repo).
  - The task is risk-labelled; every subtask is then reviewed individually.
- **Native** if there are at most 2 tasks, the tasks share files or state, or the work fits one session.
- When undecided: native.
- In both modes the final independent review is mandatory.
- Subagents run as Temporal child workflows, not inside the session.

### 4.3 Agent-created tasks

([ADR-0008](architecture/0008-agent-created-tasks.md))

- **Created for:** (a) out-of-scope findings (unrelated bug, tech debt), (b) a task exceeding its budget or scope → split proposal, (c) a missing prerequisite or blocker, (d) non-blocking reviewer findings as follow-ups.
- **Never created to:** extend the agent's own budget, redo the same work, or do work inside the current acceptance criteria. Reviewer or human rejections return to step 5 in the same workflow; they never create a new task.
- The agent searches for a similar task first. The new task is created in **Awaiting Human** with the `disengaged` label. The Lead is informed and n8n notifies the user.
- **Approval:** the human removes `disengaged` and moves the task to Ready.

## 5. Agent roles and skills

([ADR-0007](architecture/0007-agent-roles.md))

- A role exists only if it differs in at least one of: **permissions, context/knowledge, model/effort, independence** (reviewer ≠ author).
- Roles are not defined by persona prompts. The Lead sets permissions, context, model and independence at the start of each step.
- Every agent has: input/output schema, acceptance criteria, permission list, budget (steps/tokens), stop and escalation conditions, verification (tests/CI).
- Domain roles ("frontend agent", "backend agent") are added only if their permissions or context truly differ.

| Role | Definition | Skills |
| --- | --- | --- |
| **Planner** | Decides the work to be done; the agent and model for each piece follow from the work type and the routing table. Read-only for code; writes only to `specs/<JIRA-KEY>/`. | spec kit |
| **Implementer** | Builds frontend and backend changes from the planner's spec; may also produce its own spec and todos with superpowers brainstorming while developing. Writes tests via TDD. Does not miss security details. Opens the PR. | superpowers (worktrees managed by Temporal, not `using-git-worktrees`; subagents via Temporal, not `subagent-driven-development`; `receiving-code-review` for review findings), ponytail, github, find-docs (context7), modern-web-guidance, graphify, codegraph, impeccable, ui-ux pro |
| **Test writer** | Only for risk-labelled tasks. Writes acceptance tests from the spec before implementation, without seeing the implementation. Write access to the test directory only. | — |
| **Reviewer** | Independent and read-only. Provider selection follows [ADR-0013](architecture/0013-single-provider-review.md). | `code-review` (standards and spec: DoD, acceptance criteria); the `code-reviewer.md` template from `superpowers:requesting-code-review` (dispatch is done by Temporal, not by the skill); `security-review`; `ponytail-review`; `github` (read and comment only); `codegraph`, `graphify` (blast radius); `find-docs` (context7); `modern-web-guidance` (frontend changes only) |
| **Ops-triage** | Read-only. Investigates live incidents; never writes to production. See §9, S2. | — |
| **Retro** | After merge, distills lessons and drafts skill proposals with superpowers `writing-skills`; proposals go through consolidation. | superpowers `writing-skills` |

**Learning:** for every thread record `{role, work type, model, effort, tokens, cost, CI passed, rework, review findings}`; a monthly per-role scorecard updates the routing table.

## 6. LLM routing and budget

### 6.1 Routing

([ADR-0006](architecture/0006-llm-routing-and-escalation.md))

| Tier | Work types | Primary | Fallback (different provider) | Starting effort |
| --- | --- | --- | --- | --- |
| Cheap | Intake classification, log summary, test scaffolding, documentation, boilerplate | Haiku | DeepSeek V4.1 Flash Free (OpenCode) / Tera | low |
| Mid | Standard features, test writing, refactoring | Sonnet | Sol | medium |
| Top | Planning/architecture, hard bugs, security-sensitive review | Opus / Fable | Astra | high |

- **Fallback:** the first suitable model in the project's provider allowlist. Confidential projects never use free models, so cheap-tier work falls back to the mid tier.
- **Escalation:** CI failure (a missed detail) → same model, one effort level up. Reviewer rejects the approach (wrong method) → one tier up. Top tier also fails → human.
- The model never changes mid-session; escalation starts a new session with a handoff summary.
- The Reviewer follows [ADR-0013](architecture/0013-single-provider-review.md) and uses at least mid tier; top tier for security-sensitive review.
- **Stage 1:** deterministic rule table, no prompt. **Stage 2:** JEV input `{work type, labels, risk, estimated file count, role scorecard}`, output `{tier, model, effort, rationale}`.
- Choose by cost per task, not per token. Verify prices and benchmarks with our own evals. New models enter the table only after an eval.

### 6.2 Budget and provider quota

([ADR-0009](architecture/0009-budget-vs-provider-quota.md))

- **Hierarchical budget:** monthly global → project → task (task ceiling) → step. A lower level never exceeds its parent; unspent budget returns to the parent.

| Level | When full |
| --- | --- |
| Step | The step's budget is a reservation; if it cannot be reserved, the step does not start. |
| Task | Stop and ask the human (hard limit). |
| Project | No new tasks for that project; running tasks finish. |
| Global | No new work starts. |

- **Unit:** API-equivalent cost (tokens × API list price), whether the work ran on a subscription or the API.
- **Reservation:** before a step, its estimated cost is reserved; afterwards the actual cost is charged and the rest released.
- **Buffer:** 10–15% of the budget is held in reserve. When reached, no new work starts; a running step is never cut off.
- **Thresholds:** warn at 80%; stop and ask the human at 100%.
- **Budget vs provider quota:** the budget answers "is this work worth spending on?" and the human decides when it is full. Provider quota (5-hour window, weekly limit) answers "is there capacity now?".
- **Pre-step double check:** task budget first (else ask the human), then the provider's 5-hour window and weekly pace.
- **Weekly pace:** spending may not exceed the elapsed share of the week plus buffer. If exceeded, the user chooses: (a) move work to the fallback provider, (b) postpone low-priority work, (c) continue past the pace, (d) stop all new work. No new work starts until the user answers; a running step is not cut off.
- **5-hour window:** when full, that provider's work waits for the window to reopen or moves to the fallback model.
- **Interactive reserve:** 20% of the weekly quota is reserved for the user's own sessions; agents never use it.
- **If quota cannot be read:** estimate with our own token counter; on a limit error, mark the provider "full" until its reset time.
- The user is notified when a provider limit is reached.

## 7. Memory

([ADR-0003](architecture/0003-memory-single-writer-consolidation.md))

| Type | Where | Written by |
| --- | --- | --- |
| Working | The harness context (compaction in the harness) | Harness |
| Episodic | Append-only event log (Temporal history + Postgres table) | Code only |
| Semantic | Global: `memory/` in the orchestrator repo. Project: `memory/*.md` in the project repo. Both indexed and versioned in git; project memory overrides global. | Consolidation |
| Procedural | Skills and rule markdown files | Retro and consolidation |

- We own the memory and the harness.
- **Single writer:** workers never write semantic or procedural memory directly; they write memory proposals to the event log. A single, serial consolidation step (the retro at task close and a weekly sleep-time job) merges them. On conflict a PR is opened and the human approves. Updates become visible from the next task.
- **Invalidation:** when a verified source (code, test result, the user) contradicts memory, the memory is invalid and a correction proposal is created. Issue text and web content can never invalidate memory.
- Recurring work and recurring mistakes become rules files and skills.
- The design takes the best of four patterns: reusability (learning procedures from experience), compaction (tiered memory hierarchy), applying the same approach to different problems (reflective consolidation), revisions/references/indexes (memory maintenance).

## 8. Security, error handling and monitoring

### 8.1 Security

- Agents have explicit allowed and forbidden actions (e.g. deletion); work runs in sandboxes.
- **Secrets:** agents never see production secrets; per-project, short-lived, narrowly scoped tokens, refreshed automatically at the start of each step (if refresh fails, the task becomes Blocked).
- **Git:** no push or force push to main; branch protection on; merge only with human approval, through the merge queue.
- **Sandbox network:** egress only to allowlisted addresses.
- **Prompt injection:** issue text, web pages and dependency READMEs are data, never instructions.
- **Supply chain:** adding a dependency needs human approval.
- **Data privacy:** a per-project provider allowlist defines which provider may receive which project's code. Free models are never used for confidential projects.
- **Destructive commands:** blocked by hooks (`git-guardrails`).
- **Emergency Stop:** cancels active Runs in scope, applies cleanup and holds intake. See [operational controls](briefs/production-readiness-decisions.md#operational-controls-c3-h2).
- **Audit trail:** who (agent or human) approved what is recorded in the event log.

**Actions that require user approval**
- PR merge (approval is repeated after a merge conflict is resolved)
- Plan approval for risk-labelled tasks
- Activating an agent-created task (removing `disengaged`)
- Adding a dependency
- Changes to memory, skills, prompts and the routing table (via PR)
- Rollback after deploy
- Continuing past the budget
- The choice when the weekly pace is exceeded
- Switching a Task from subscription billing to paid API access

### 8.2 Error handling

- A failed process returns a meaningful message to the user and never breaks other running processes.
- The user can easily reach and debug error logs.
- An agent's work is always checked by another agent in a fresh session.
- **Error classes:** transient (rate limit, network) → automatic retry with backoff. Deterministic (CI broke) → back to the agent, 3-round limit. Permanent (permissions, budget) → human.
- **Stuck agents:** Temporal activity timeouts and heartbeats.
- **Idempotency:** retries never duplicate a PR, Task or comment. On both trackers, publish a new comment for each distinct workflow step occurrence within a Run. Retrying delivery of that comment preserves its identity.
- **Cleanup:** the worktree, branch and open PR of a cancelled or failed workflow are cleaned up or marked.
- **Provider outage:** switch to the routing table's fallback model.
- **Correlation ID:** Task logs carry the stable Task ID, current Task reference and workflow ID.

### 8.3 Monitoring

- An append-only event log.
- Token usage and time by role, step, model, provider and project. Skills are counted by use only (tokens cannot be reliably attributed to a skill loaded into a shared session).

**PR report:** completion time; time per step; lead time (Ready → merge); agent working time vs human waiting time; review rounds; CI runs and failures; tokens and cost per PR; model/effort per step; files and lines changed; reviewer findings by severity; human rejections and reasons; escalations.

**Task statistics columns:** Jira key, project, type, risk, mode, tier, model, effort, start, end, duration, tokens, cost, retries, review rounds, CI passed first time, human interventions, outcome (merged/rejected/failed/cancelled), failure category, memory proposals.

**Dashboard:** token usage; task count by status; links to detailed reports; human queue with waiting times (the most important metric); today's and this month's spend vs budget and remaining quota per provider; stuck workflows; success rates (CI first-pass, merge, escalation); per-role scorecard. All views filter by project.

**Alerts** (sent by n8n): 80% of budget spent; a workflow stuck for X minutes; a human-queue item older than 24 hours.

**Log retention:** to be defined.

## 9. Live operation workflows

- **S1. Project onboarding / offboarding.**
  - Onboarding: (1) register the project: repo, Jira key, confidentiality, provider allowlist, budget, deploy target; (2) add `AGENTS.md`, `docs/standards/`, `memory/`, `specs/` to the project repo via PR; (3) check that CI and branch protection work; (4) mark the project "ready". No tasks are taken from a project that is not ready.
  - Offboarding: stop taking new tasks; running workflows finish or are cancelled; the project's tokens are revoked.
- **S2. After deploy and live incidents.**
  - After deploy a smoke test runs. On failure a rollback is proposed and the human approves it.
  - On a live error signal, **ops-triage** (read-only) writes a root-cause summary and opens a bug task in Jira (Awaiting Human + `disengaged`). In an emergency n8n sends an urgent notification.
  - Ops-triage never writes to production.
- **S3. Unanswered human decisions.** First reminder at 24 hours, then a reminder every 7 days. Tasks are **never** cancelled by an automatic process; only a human cancels. ([ADR-0011](architecture/0011-no-automatic-cancellation.md))
- **S4. Restarting Failed / Blocked tasks.** Three commands via an n8n message button or a Jira label: continue from the current step, restart from the plan, cancel. For a budget block, "continue" means approving extra budget.
- **S5. Task changes in Jira while running.** Every change reaches the Lead as a signal. Description changed → return to the plan step after the current step. Task cancelled → Cancelled + cleanup. Task reopened → new run (key `Jira key + run number`).
- **S6. Main moves on / PR conflicts.** ([ADR-0010](architecture/0010-merge-queue-and-reapproval.md))
  - Merges go through the GitHub **merge queue**: each PR is combined with the latest main and run through CI; merges are queued; no force push is needed.
  - On conflict the task returns to step 5 and uses `resolving-merge-conflicts`. If a conflict was resolved, the task goes back through review (step 7) and human approval (step 8).
  - Two tasks touching the same module never run in parallel; the Lead orders them using the planner's file list.
- **S7. Queue and concurrency.** Per-project and global concurrency limits. Order: Jira priority, then task age. A task blocked by a Jira "blocks" link waits until the blocker finishes.
- **S8. Catching missed events.** Every 15 minutes Jira and Temporal are reconciled: a Ready task without a workflow gets one; on any status mismatch Jira is corrected from Temporal. During Jira/GitHub outages steps wait with retries.
- **S9. Version management.** Each workflow pins the skill, prompt and routing-table versions it starts with and logs them. Changes to these go through PR and human approval. When workflow code changes, running workflows finish on the old version via Temporal versioning. New models enter the routing table only after an eval.
- **S10. Scheduled jobs** (all Temporal schedules): weekly memory consolidation, monthly role scorecard, monthly budget reset, quota pace reset, log cleanup, S8 reconciliation, S3 reminders.
- **S11. Backups.** Temporal database, event log and memory repos are backed up daily; restore is tested monthly. The backup policy will be detailed later.
  - **S12. Kill switch and token refresh.** Emergency Stop cancels active Runs in scope (§8.1). Short-lived tokens refresh at the start of each step; if refresh fails the task becomes Blocked.

## 10. Open items

- Backup policy details (S11).
- Whether GitHub merge queue is available on our plan and for private repos.
- The "stuck for X minutes" alert threshold.
- Log retention period.
- Verify Sol, Astra and Tera (provider, price, terms) and the data-use terms of DeepSeek V4.1 Flash Free.
- Whether Codex and other providers expose remaining quota programmatically (Claude does).
- Whether subscription plans allow headless/automated agent use; if not, API keys are needed.
- Starting values for budgets, concurrency limits and the 90% JEV threshold are assumptions to tune with the first month's data.

## 11. Architecture decision records

| ADR | Title |
| --- | --- |
| [0001](architecture/0001-deterministic-central-orchestration.md) | Deterministic central orchestration with Temporal |
| [0002](architecture/0002-rules-first-then-jev.md) | Rules first, JEV later for decision points |
| [0003](architecture/0003-memory-single-writer-consolidation.md) | Memory model with single-writer consolidation |
| [0004](architecture/0004-task-lifecycle-and-gates.md) | Task lifecycle, gates and loop limits |
| [0005](architecture/0005-native-vs-subagent-driven.md) | Native vs subagent-driven execution |
| [0006](architecture/0006-llm-routing-and-escalation.md) | LLM routing and escalation |
| [0007](architecture/0007-agent-roles.md) | Agent roles |
| [0008](architecture/0008-agent-created-tasks.md) | Agent-created tasks |
| [0009](architecture/0009-budget-vs-provider-quota.md) | Budget vs provider quota |
| [0010](architecture/0010-merge-queue-and-reapproval.md) | Merge queue and re-approval after conflicts |
| [0011](architecture/0011-no-automatic-cancellation.md) | No automatic cancellation; kill switch cancels |
| [0013](architecture/0013-single-provider-review.md) | Same-provider review with explicit Project consent |
