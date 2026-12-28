# Jira Reconciliation and Workflow Upgrades Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reconcile missed Jira intake, Jira edits, and Temporal-to-Jira status drift every 15 minutes via a Temporal schedule without duplicate workflows or comments, while preserving active Runs across workflow version upgrades.

**Architecture:** A pure domain planner (`src/jira-reconciliation.ts`) derives authoritative Temporal status and plans idempotent actions per Jira issue. A PostgreSQL store (`src/jira-reconciliation-store.ts`, `db/037-jira-reconciliation.sql`) records reconciliation runs, actions, and pinned workflow versions. Reconciliation activities (`src/jira-reconciliation-activities.ts`) run on a 15-minute Temporal schedule in `src/maintenance-worker.ts` (`pc-erwin-jira-reconciliation-15m`) and reuse `jira-lead/<jiraKey>/<run>` `signalWithStart` plus `pc-erwin-run` comment reservation to prevent duplicates under outages and concurrent webhooks. Workflow upgrades use Temporal `patched()` plus a `workflowVersion` query and optional `workerDeploymentOptions` pinning (`src/workflow-versioning.ts`, `src/workflows.ts`, `src/worker.ts`).

**Tech Stack:** TypeScript, Node.js 24, `@temporalio/client`, `@temporalio/worker`, `@temporalio/workflow`, Fastify, PostgreSQL, Docker Compose.

**Spec:** GitHub issue #36, `docs/PC Erwin.md` (S8, S9, S10), `docs/architecture/0001-deterministic-central-orchestration.md`, `docs/architecture/0004-task-lifecycle-and-gates.md`.

## Global Constraints

- Temporal is the single source of truth for state; state flows one way, Temporal → Jira.
- Canonical statuses: `Ready`, `In Progress`, `Awaiting Human`, `Waiting`, `Blocked`, `Failed`, `Done`, `Cancelled`.
- No new npm dependencies and no real external credentials (fixtures only).
- All docs, comments, commits, and PR text in English.
- Existing `npm run test:replay` activity count assertions in `src/replay.ts` must remain green.

## Review Focus

1. **Jira outage mid-reconciliation (503 / 429 Retry-After / ECONNREFUSED):** Activity throws retryable error with `nextRetryDelay` when `Retry-After` is set; retry after recovery creates zero duplicate workflows or comments.
2. **Concurrent webhook + reconciliation schedule for the same Ready Task:** Both use `signalWithStart` on `jira-lead/<jiraKey>/<run>` and `jira_runs` primary key + `comment_reserved`, yielding exactly one workflow and one Jira comment.
3. **Jira status changed to Cancelled while Temporal Run is RUNNING:** Reconciliation treats Jira `Cancelled` as a Jira cancellation edit (cancels Temporal workflow) rather than overwriting Jira back to `In Progress`.
4. **Draining / offboarding / unready project:** Reconciliation skips new intake (`skipped-project-not-ready`) while still correcting status drift for already-active Runs.
5. **Active Run during workflow upgrade:** A Run started on v1 finishes on its pinned v1 path after v2 worker rollout, while new Runs use v2, and both histories pass `Worker.runReplayHistory`.

---

### Task 1: Schema Migration and Pure Reconciliation Planner (TDD)

**Files:**
- Create: `db/037-jira-reconciliation.sql`
- Modify: `compose.yaml`
- Create: `src/jira-reconciliation.ts`
- Test: `test/jira-reconciliation.test.mjs`

- [ ] **Step 1:** Write failing unit tests in `test/jira-reconciliation.test.mjs` covering `deriveAuthoritativeJiraStatus` and `planIssueReconciliation` (missed intake, project readiness, `disengaged`, cancellations/kill-switch, Jira edits, status drift correction).
- [ ] **Step 2:** Run `npm run build && node --test test/jira-reconciliation.test.mjs` and confirm failure.
- [ ] **Step 3:** Implement `src/jira-reconciliation.ts` and `db/037-jira-reconciliation.sql`, and mount migration in `compose.yaml`.
- [ ] **Step 4:** Run tests and confirm pass.

### Task 2: Store, Activities, Outage/Concurrency Resilience, and API (TDD)

**Files:**
- Create: `src/jira-reconciliation-store.ts`
- Create: `src/jira-reconciliation-activities.ts`
- Create: `src/jira-reconciliation-api.ts`
- Modify: `src/api.ts`
- Test: `test/jira-reconciliation.test.mjs`

- [ ] **Step 1:** Add failing tests for Jira outage retries (503, 429 Retry-After, ECONNREFUSED), repeated events, concurrent webhook + reconciliation delivery (no duplicate workflows or comments), status drift correction in Jira, and Jira cancellation/description-edit reconciliation.
- [ ] **Step 2:** Run tests and confirm failure.
- [ ] **Step 3:** Implement store, activities, and API routes; wire into `src/api.ts`.
- [ ] **Step 4:** Run tests and confirm pass.

### Task 3: 15-Minute Temporal Schedule in Maintenance Worker (TDD)

**Files:**
- Modify: `src/maintenance-workflows.ts`
- Modify: `src/maintenance-worker.ts`
- Modify: `compose.maintenance.yaml`
- Modify: `compose.jira.yaml`

- [ ] **Step 1:** Add `jiraReconciliationWorkflow` to `src/maintenance-workflows.ts` and register `pc-erwin-jira-reconciliation-15m` (`*/15 * * * *`, `ScheduleOverlapPolicy.SKIP`) in `src/maintenance-worker.ts`.
- [ ] **Step 2:** Pass optional Jira environment variables through `compose.maintenance.yaml` and `compose.jira.yaml`.

### Task 4: Workflow Versioning and Live Upgrade Preservation (TDD)

**Files:**
- Create: `src/workflow-versioning.ts`
- Modify: `src/workflows.ts`
- Modify: `src/worker.ts`
- Test: `test/workflow-upgrade.test.mjs`

- [ ] **Step 1:** Write failing unit tests for `workflow-versioning.ts` (`workerDeploymentOptionsFromEnv`, version metadata) and Temporal workflow upgrade behavior (`patched()` + `workflowVersion` query).
- [ ] **Step 2:** Run tests and confirm failure.
- [ ] **Step 3:** Implement `src/workflow-versioning.ts`, wire `patched(WORKFLOW_UPGRADE_PATCH_ID)` and `workflowVersion` query into `lead` and `jiraLead` in `src/workflows.ts`, and wire `workerDeploymentOptions` into `src/worker.ts`.
- [ ] **Step 4:** Run tests and confirm pass.

### Task 5: End-to-End Docker Compose Tests, Docs, and Full Verification

**Files:**
- Create: `test/jira-reconciliation-compose.test.mjs`
- Create: `test/fixtures/workflow-upgrade-v1.mjs` (or inline test fixture)
- Create: `docs/jira-reconciliation-workflow-upgrades.md`
- Modify: `package.json`

- [ ] **Step 1:** Add compose integration test `test/jira-reconciliation-compose.test.mjs` verifying:
  - 15-minute Temporal schedule `pc-erwin-jira-reconciliation-15m` exists and triggers cleanly.
  - Missed intake, project readiness, `disengaged`, cancellations, Jira edits, and status drift correction from Temporal.
  - Simulated Jira outage, repeated events, and concurrent webhook + reconciliation delivery with zero duplicate workflows or comments.
  - Rolling out a new workflow version with an active Run: old work finishes on its pinned workflow version and new work uses the new version, with replay verification.
- [ ] **Step 2:** Add `test:jira-reconciliation` script to `package.json` and include it in `npm test`.
- [ ] **Step 3:** Run `npm run typecheck`, `npm run lint`, `docker compose up --build --wait`, `npm test`, `npm run test:replay`, `npm run test:slack-compose`.
