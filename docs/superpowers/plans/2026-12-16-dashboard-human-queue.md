# Dashboard Human Queue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a supervisor use the local React/Vite dashboard queue and Task detail to inspect and answer pending plan and reviewed-PR decisions through the same Lead update used by Slack.

**Architecture:** Add a small Fastify dashboard module that projects existing PostgreSQL evidence into queue/detail responses and forwards decision replies to the owning Lead. Add a dependency-light React application in `dashboard/` with fixture states for reproducible visual captures. Serve the production build from the API and proxy the Vite dev server to it.

**Tech Stack:** TypeScript, Fastify, PostgreSQL, Temporal updates, React, Vite, Node test runner.

**Spec:** GitHub issue #17, `docs/stage-1-development.md`, `docs/dashboard-design-workflow.md`, `docs/pr-approval.md`, ADR-0004 and ADR-0011.

## Global Constraints

- Keep edits to shared files (`src/api.ts`, `compose.yaml`, `Dockerfile`, `package.json`) small and isolated; all substantial logic lives in new files.
- Do not add a database migration; derive pending plan decisions from existing `task_plans`, `triage_decisions`, `lead_events`, and `human_decisions` data and reviewed PR decisions from `pr_approval_runs`.
- The dashboard is local-only and uses the same Task statuses and first-valid-reply decision semantics as Slack.
- Rejection requires a reason; duplicate and stale replies report the recorded outcome without changing it.
- No AI Studio comparison work; that is issue #18.

## Review Focus

- A plan whose step failed before human approval must not appear pending.
- A non-risk plan without an approval gate must not appear pending.
- A stale or duplicate decision must show the recorded actor/action without mutating the Lead.
- Queue times must be computed from fixed request timestamps in fixtures and real request timestamps in production.
- Dashboard routes must not expose files outside the Vite build output.

---

### Task 1: Dashboard API contract and unit tests

**Files:**
- Create: `src/dashboard-api.ts`
- Test: `test/dashboard-api.test.mjs`

**Interfaces:**
- Consumes: `DecisionReply`, `DecisionResult`, existing run records.
- Produces: `registerDashboardApi(app, { pool, submitDecision, supervisor? })`; routes:
  - `GET /api/dashboard/queue?project=<key>`
  - `GET /api/dashboard/tasks/:jiraKey/:run`
  - `POST /api/dashboard/decisions`

- [ ] **Step 1: Write failing tests** for empty/error queue responses, pending risk-labelled plan projection, pending reviewed-PR projection, project filtering, detail evidence aggregation, rejection validation, accepted forwarding, duplicate/stale/unauthorized result passthrough.
- [ ] **Step 2: Run tests and verify they fail** because `dist/dashboard-api.js` does not exist.
- [ ] **Step 3: Implement `src/dashboard-api.ts`** with schema-validated routes and SQL projections over existing tables.
- [ ] **Step 4: Run tests and verify they pass.**
- [ ] **Step 5: Commit** `add dashboard decision api contract`.

### Task 2: Connect the API to the Lead decision update

**Files:**
- Modify: `src/api.ts`
- Test: `test/dashboard-api.test.mjs`

**Interfaces:**
- Consumes: `registerDashboardApi` and the existing Temporal `submitHumanDecision` update path.

- [ ] **Step 1: Extend the failing test** to assert the registered callback receives the exact `DecisionReply` binding and returns the Lead's result.
- [ ] **Step 2: Run tests and verify failure.**
- [ ] **Step 3: Hoist the Slack submit callback in `src/api.ts` and register the dashboard module with it.**
- [ ] **Step 4: Run typecheck, lint and tests.**
- [ ] **Step 5: Commit** `connect dashboard decisions to leads`.

### Task 3: React queue and Task detail shell

**Files:**
- Create: `dashboard/index.html`, `dashboard/src/main.tsx`, `dashboard/src/App.tsx`, `dashboard/src/api.ts`, `dashboard/src/fixtures.ts`, `dashboard/src/styles.css`, `vite.config.ts`
- Modify: `package.json`, `package-lock.json` only for approved dashboard dependencies/scripts.
- Test: `test/dashboard-ui.test.mjs`

**Interfaces:**
- Consumes: dashboard API JSON contract from Task 1.
- Produces: routes `/dashboard/` and `/dashboard/tasks/:jiraKey/:run`; fixture modes `?fixture=queue`, `?fixture=empty`, `?fixture=error`, `?fixture=stale` with fixed time `2026-12-16T12:00:00Z` and viewport classes `viewport-desktop` / `viewport-mobile`.

- [ ] **Step 1: Write failing UI contract tests** for fixture data shape, decision form validation and required view copy/states.
- [ ] **Step 2: Run tests and verify failure.**
- [ ] **Step 3: Implement the React shell, shared navigation, project filter, elapsed waits, evidence sections and approve/reject controls.**
- [ ] **Step 4: Run dashboard build, typecheck, lint and tests.**
- [ ] **Step 5: Commit** `add dashboard queue and task detail`.

### Task 4: Serve and verify the dashboard end to end

**Files:**
- Create: `src/dashboard-static.ts`
- Modify: `src/api.ts`, `Dockerfile`, `compose.yaml` if required for local startup.
- Test: `test/dashboard-compose.test.mjs`

**Interfaces:**
- Serves `dashboard/dist` at `/dashboard/` with path traversal protection; API routes remain under `/api/dashboard/*`.

- [ ] **Step 1: Write failing compose/API tests** for the queue page, deep Task detail route fallback, static asset serving and path traversal rejection.
- [ ] **Step 2: Run tests and verify failure.**
- [ ] **Step 3: Implement static serving and Docker build wiring.**
- [ ] **Step 4: Run the real compose stack, start a synthetic risk-labelled Run, answer it through the dashboard API, and verify duplicate handling.**
- [ ] **Step 5: Capture queue/detail/empty/error/stale fixture views at matching desktop and mobile viewport sizes.**
- [ ] **Step 6: Commit** `serve dashboard locally`.

### Task 5: Review and completion verification

**Files:**
- Modify only defects found by review.

- [ ] **Step 1: Run full typecheck, lint, unit tests, compose tests and replay check.**
- [ ] **Step 2: Dispatch a code review against the branch diff and fix Critical/Important findings.**
- [ ] **Step 3: Rebase on current `master`, verify zero shared-file conflicts and rerun targeted checks.**
- [ ] **Step 4: Open the PR with `Closes #17`, evidence, screenshots and local startup instructions.**
