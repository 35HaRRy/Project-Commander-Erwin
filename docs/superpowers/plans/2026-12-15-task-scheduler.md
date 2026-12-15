# Task Scheduler Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Schedule ready Tasks across projects by Jira priority and age while enforcing global, project and module concurrency.

**Architecture:** Add an isolated scheduler domain module, an in-memory/PostgreSQL store boundary, a Fastify plugin and migration `db/016-task-scheduling.sql`. The store owns atomic leasing and exactly-once terminal capacity release; the API uses an injected dispatcher so workflow startup remains replaceable and testable.

**Tech Stack:** TypeScript, Node.js test runner, Fastify, PostgreSQL, Temporal client injection.

**Spec:** GitHub issue #31 and `docs/stage-1-development.md` extending-the-pilot concurrency requirements.

## Global Constraints

- New behavior lives in new files; shared files receive only small registration/script/include additions.
- Migration is `db/016-task-scheduling.sql`; no migration number below 016 is touched.
- No new dependencies or external credentials.
- English code, tests, commits, docs and PR.
- Public seams under test: scheduler domain API, scheduler store API, scheduler HTTP API, PostgreSQL migration/store behavior.

## Review Focus

- A queued Task whose Jira blocker is not Done must not lease capacity.
- Tasks touching overlapping planner modules in one project must serialize even when project/global capacity is available.
- Work in independent projects must use available global capacity independently.
- Repeated failure/cancellation completion must emit exactly one capacity release.
- Leases abandoned before dispatch must become eligible again after expiry without duplicate workflow execution.

---

### Task 1: Scheduler domain and in-memory store

**Files:**
- Create: `src/task-scheduler.ts`
- Create: `src/task-scheduler-store.ts`
- Test: `test/task-scheduler.test.mjs`

**Interfaces:**
- Produces: `modulesForPlannerFiles(files)`, `chooseEligibleTasks(tasks, blockerStates, limits)`, `inMemoryTaskSchedulerStore()`.
- Store methods: `enqueue`, `updatePlan`, `recordJiraBlocker`, `configureLimit`, `leaseEligible`, `markStarted`, `abortLease`, `finish`, `readTask`, `listTasks`, `readConfig`, `events`, `metrics`.

- [ ] **Step 1: Write the failing ordering/serialization test**

Covers two projects, Jira priority then age, independent work, a shared planner-derived module, and re-evaluated eligibility after a plan change.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test test/task-scheduler.test.mjs`
Expected: FAIL because `dist/task-scheduler.js` does not exist.

- [ ] **Step 3: Implement domain ordering, module extraction and the in-memory store**

- [ ] **Step 4: Run test to verify it passes**

- [ ] **Step 5: Commit**

### Task 2: Capacity release and configuration calibration

**Files:**
- Modify: `src/task-scheduler.ts`
- Modify: `src/task-scheduler-store.ts`
- Test: `test/task-scheduler.test.mjs`

- [ ] **Step 1: Write failing tests for configurable limits, queue-time metrics and exactly-once release**
- [ ] **Step 2: Run focused tests and verify failure**
- [ ] **Step 3: Implement configuration, lease/start timestamps, metrics and exactly-once terminal release**
- [ ] **Step 4: Run focused tests and verify pass**
- [ ] **Step 5: Commit**

### Task 3: HTTP API and migration

**Files:**
- Create: `src/task-scheduler-api.ts`
- Create: `db/016-task-scheduling.sql`
- Create: `compose.scheduler.yaml`
- Modify: `src/api.ts` (register plugin and health tables only)
- Modify: `compose.yaml` (include scheduler compose file)
- Modify: `package.json` (add focused test script)
- Test: `test/task-scheduler.test.mjs`
- Test: `test/task-scheduler-compose.test.mjs`

- [ ] **Step 1: Write failing API tests with an injected dispatcher**
- [ ] **Step 2: Run focused tests and verify failure**
- [ ] **Step 3: Implement Fastify registration and validation**
- [ ] **Step 4: Run focused API tests and verify pass**
- [ ] **Step 5: Add migration and PostgreSQL integration test for persistence, permissions, leasing and exactly-once release**
- [ ] **Step 6: Run migration test and verify pass**
- [ ] **Step 7: Commit**

### Task 4: Verification, review and PR

**Files:**
- Create/modify only fixes required by verification or review.

- [ ] **Step 1: Run typecheck, lint, focused tests, fresh-volume Compose test suite and replay**
- [ ] **Step 2: Rebase on master and inspect merge-conflict surface**
- [ ] **Step 3: Run branch code review and fix Critical/Important findings**
- [ ] **Step 4: Open PR with `Closes #31`; move issue labels through pr-created/reviewing**
- [ ] **Step 5: Wait for CI and Devin Review; fix and verify**
