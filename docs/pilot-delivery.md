# End-to-End Pilot Delivery (Intake to Closure)

This document records the setup requirements, repeatable acceptance scenario, and operator evidence contract for demonstrating Project Commander Erwin end to end on a real personal pilot Task from Jira intake through protected merge and Jira `Done` closure.

## Scope & Guardrails

The delivery flow exercises the complete 11-step lifecycle (`jiraLead` in `src/workflows.ts`):

1. **Jira intake** (`POST /webhooks/jira`): signed webhook admission with deterministic Temporal workflow identity (`jira-lead/<jiraKey>/<run>`). Duplicate deliveries before, during, or after execution do not start a second Run, PR, or human decision.
2. **Task input parsing** (`src/jira-task-input.ts`): extracts plain-text or Atlassian Document Format (ADF) summary, description, acceptance criteria, and labels from the Jira issue into readiness-compatible `TaskInput`.
3. **Assignment pinning, triage, clarity gate, and planning**: pins the active Claude Code (planner/implementer) and Codex (read-only independent reviewer) assignment snapshot for the Run and produces a validated plan.
4. **Native TDD implementation & CI verification**: runs isolated red/green TDD implementation on one feature branch, opens a single PR, and verifies required status checks.
5. **Independent review, correction, and fresh review**: runs a fresh read-only Codex review; when a blocking defect is found, performs a native correction on the same Run, branch, and PR, re-verifies CI, and obtains a fresh Codex approval.
6. **Human approval through the working dashboard pair & cross-channel staleness**: surfaces the pending `pr-approval` decision in the working queue/detail dashboard pair (`/dashboard/`, `GET /api/dashboard/queue`, `GET /api/dashboard/tasks/:jiraKey/:run`, `POST /api/dashboard/decisions`) while the parallel design comparison remains pending. Once approved, a stale cross-channel reply from Slack (`POST /webhooks/slack/decisions`) for the same gate is rejected without recording a second decision.
7. **Protected merge & post-merge closure**: merges the exact approved head SHA through the ADR-0012 serialized merge fallback (when a personal repository has no native GitHub Merge Queue) under strict required status checks, records post-merge cost and timing metrics (`GET /runs/:jiraKey/:run/post-merge`), writes the Run summary to Jira, and transitions the Jira issue to `Done`.

## Setup Requirements

Running the full personal pilot requires:

- **Docker Compose stack**: PostgreSQL, Temporal, Fastify API, Worker, and the built dashboard working pair (`compose.yaml`).
- **Jira integration**: signed Jira webhook (`POST /webhooks/jira`) and Jira project readiness registration (HTTPS `.atlassian.net` URL in production; loopback HTTP is accepted for local fixture runs).
- **Slack integration**: signed Slack decision interactions (`POST /webhooks/slack/decisions`), `SLACK_SIGNING_SECRET`, `SLACK_TEAM_ID`, and `SLACK_SUPERVISOR_ID`.
- **Agent accounts & assignments**: validated Claude Code (`claude-agent-acp`) and Codex (`codex-acp`) subscription accounts with an activated project-scoped assignment change.
- **Protected target repository**: protected default branch (`main`) with strict required status checks; user-owned personal repositories without native GitHub Merge Queue automatically use the ADR-0012 serialized merge lane.

## Repeatable Acceptance Scenario

Run the fixture-backed acceptance scenario against the local Compose stack (no real external credentials required):

```bash
npm run test:pilot-delivery
```

The suite (`test/pilot-delivery.test.mjs` and `test/fixtures/pilot-delivery-e2e.mjs`) verifies:

- Unit coverage for plain-text and ADF Jira Task parsing (`extractJiraTaskInput`, `isValidJiraPilotBaseUrl`).
- Unit coverage for structured operator evidence generation and Markdown report rendering (`buildPilotDeliveryEvidence`, `renderPilotDeliveryReport`).
- An isolated end-to-end Compose run with real PostgreSQL, Temporal, Fastify API, Worker, bare Git repository, and synthetic Jira, GitHub, Slack, and ACP servers covering:
  - Duplicate Jira webhook deliveries before and after closure (`1` Run total).
  - One real correction round after a blocking Codex review finding, followed by fresh Codex approval on the same PR (`1` PR total, `2` review rounds, `2` CI verification rounds).
  - Working queue/detail dashboard UI inspection and approval (`POST /api/dashboard/decisions`), followed by a rejected stale Slack reply (`POST /webhooks/slack/decisions`) (`1` human decision total).
  - Protected merge of the exact approved head SHA via the ADR-0012 serialized merge fallback (`serialized-fallback`).
  - Post-merge closure (`status: "closed"`, `jiraSync.status: "done"`), Jira `Ready -> In Progress -> Done` transitions, recorded cost, lead time, human wait, step timings, and final Jira and GitHub links.

## Operator Evidence Report

`src/pilot-delivery-evidence.ts` builds a structured `PilotDeliveryEvidence` object and renders a Markdown operator report containing:

- **Final links**: Jira issue URL and final status, GitHub PR URL and merge commit SHA, repository/base branch, merge path, and Temporal workflow/execution IDs.
- **Observed cost & timings**: settled micro-USD spend (formatted as USD), end-to-end lead time, human wait time, CI and review rounds, and per-step durations.
- **Idempotency & guardrails**: Run count, PR count, human decision count, correction rounds, stale cross-channel replies rejected, and duplicate Jira deliveries ignored.
- **Setup requirements**: exact stack, webhook, agent assignment, and branch protection prerequisites used for the run.
