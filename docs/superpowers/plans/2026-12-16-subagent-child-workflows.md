# Subagent Child Workflow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Execute approved subagent-driven plans as Temporal child workflows with durable evidence for mode selection, independent retry, write serialization, per-child risky review, parent-budget allocation, and mandatory final independent review before any PR decision.

**Architecture:** Add a pure schedule builder, a durable two-table evidence store, subagent execution activities, and one Temporal child workflow. The Lead invokes the orchestrator only when reassessment selects `subagent-driven`; native work stays on the existing path. Child implementation evidence is deterministic Stage 1 simulation evidence; it proves the Temporal orchestration and leaves real Implementer composition outside this issue.

**Tech Stack:** TypeScript, Temporal child workflows, PostgreSQL, Fastify, Node.js test runner, Docker Compose.

**Spec:** GitHub issue #33, `docs/PC Erwin.md` section 4.2, ADR-0005, Stage 1 development plan, and issue #32's deliberate child-execution gap.

## Global Constraints

- New behavior lives primarily in new files; shared files receive only small registration/endpoint/lifecycle additions.
- Migration is `db/020-subagent-execution.sql`; no lower-numbered migration is touched.
- No new dependencies or external credentials.
- English code, tests, commits, docs and PR.
- Parent budget means the already approved/reserved `implement` step budget; child allocations must be positive and sum within that reservation.
- Children are Temporal child workflows. Their simulated activity retries must be independently visible per child.
- Risk-labelled Tasks require a review record for every child before child success.
- Overlapping files/modules and dependencies must never be placed in the same parallel group.
- Both native and subagent-driven executions must pass independent review before human PR approval.

## Review Focus

- Child workflow orchestration must not fall back to ordinary `simulateStep` for `implement` in subagent-driven mode.
- Activity retry evidence must be per child rather than a parent-wide retry count.
- Overlap detection must cover file/file, module/module, and file/module containment conservatively.
- Native shared-state work must remain native and must not create child evidence.
- Final independent review evidence must identify the execution mode and precede human approval in both modes.

---

### Task 1: Schedule builder and durable evidence store

**Files:**
- Create: `src/subagent-execution.ts`
- Create: `src/subagent-execution-store.ts`
- Create: `db/020-subagent-execution.sql`
- Test: `test/subagent-execution.test.mjs`

**Interfaces:**
- Produces: `buildSubagentExecutionSchedule(subtasks, parentBudgetMicros, requiresReview)`, `groupSubtasks(schedule)`, `subagentWorkflowId(parentWorkflowId, item)`.
- Types: `SubagentScheduleItem`, `SubagentExecutionSchedule`, `SubagentExecutionRunRecord`, `SubagentChildRunRecord`.
- Store methods: `startRun`, `markChildStarted`, `finishChildImplementation`, `finishChildReview`, `finishRun`, `readRun`, `readLatestRun`.

- [ ] **Step 1: Write failing tests for independent grouping, overlap serialization, dependency ordering, positive bounded budget allocation, and in-memory store immutability/retry evidence**
- [ ] **Step 2: Run `npm run build && node --test test/subagent-execution.test.mjs` and verify failure because the modules do not exist**
- [ ] **Step 3: Implement the deterministic schedule builder, in-memory store, PostgreSQL store and migration**
- [ ] **Step 4: Run focused tests and verify pass**
- [ ] **Step 5: Commit**

### Task 2: Temporal child workflow and Lead orchestration

**Files:**
- Create: `src/subagent-execution-activities.ts`
- Modify: `src/activities.ts` (one import, one spread registration only)
- Modify: `src/workflows.ts` (small proxies, implement-step branch, child workflow export only)
- Modify: `src/contracts.ts` (small simulation fixture input type only)
- Test: `test/subagent-execution.test.mjs`

**Interfaces:**
- Consumes: Task 1 interfaces, `ProducedTaskPlan`, `TriageOutcome.risk`, `reserveWithBudgetApproval` reservation result.
- Produces: `subagentImplementation` child workflow; activities `prepareSubagentExecution`, `executeSubagentChild`, `reviewSubagentChild`, `finishSubagentExecution`.
- Simulation fixture: optional `subagent.transientFailureSubtaskId` causes exactly one first-attempt transient child activity failure for local verification.

- [ ] **Step 1: Write failing tests proving risky children require review and a transient child activity failure is independently retried**
- [ ] **Step 2: Run focused tests and verify failure**
- [ ] **Step 3: Implement activities, child workflow, parent group orchestration, failure completion, and implement-step budget use**
- [ ] **Step 4: Run focused tests and verify pass**
- [ ] **Step 5: Commit**

### Task 3: Evidence endpoint and lifecycle verification

**Files:**
- Modify: `src/api.ts` (store construction and one GET endpoint only)
- Modify: `compose.yaml` (migration mount only)
- Modify: `test/compose.test.mjs`
- Modify: `test/slack-compose.test.mjs` (risky child evidence assertions only)
- Test: `test/subagent-execution.test.mjs`

**Interfaces:**
- Produces: `GET /runs/:jiraKey/:run/subagent-execution` returning run plus children or 404.
- Existing timeline endpoints remain unchanged except implement/independent-review detail text where needed.

- [ ] **Step 1: Write failing Compose assertions for three independent children, transient retry attempts, separate-context mode, serialized overlapping writes, native shared-state mode, and final-review-before-human-approval in both modes**
- [ ] **Step 2: Run focused tests and verify failure**
- [ ] **Step 3: Implement the endpoint, migration mount, and independent-review detail evidence**
- [ ] **Step 4: Run unit and Compose lifecycle tests, fixing integration failures**
- [ ] **Step 5: Commit**

### Task 4: Documentation, verification, review and PR

**Files:**
- Create: `docs/subagent-execution.md`
- Modify: `package.json` (focused test script/include only)
- Create/modify only fixes required by verification or review.

- [ ] **Step 1: Document orchestration, evidence endpoint, schedule serialization, retry/review/budget semantics and migration application**
- [ ] **Step 2: Run typecheck, lint, focused tests, full tests, fresh-volume Compose verification and applicable replay tests**
- [ ] **Step 3: Rebase on master and inspect merge-conflict surface against PR #73 and dashboard work**
- [ ] **Step 4: Run branch code review and fix Critical/Important findings with TDD**
- [ ] **Step 5: Open PR with `Closes #33`; move issue labels through pr-created/reviewing**
- [ ] **Step 6: Wait for CI and Devin Review; fix and verify**
