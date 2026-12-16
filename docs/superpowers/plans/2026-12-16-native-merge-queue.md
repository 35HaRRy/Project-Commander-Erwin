# Native Merge Queue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Route approved native pull requests through GitHub Merge Queue, reconcile the result safely, and send queue conflicts back through correction, CI, independent review and fresh human approval.

**Architecture:** Add an isolated merge-queue domain with a GitHub provider interface, durable PostgreSQL evidence, worker activities, and a Lead loop invoked only when native implementation produced a pull request. The GitHub implementation uses fixtures in tests; no real merge queue or credential is exercised.

**Tech Stack:** TypeScript, Temporal activities/workflows, PostgreSQL, Node test runner, GitHub REST/GraphQL fixture.

**Spec:** GitHub issue #21 plus [ADR-0010](../../architecture/0010-merge-queue-and-reapproval.md), [ADR-0012](../../architecture/0012-merge-without-native-queue.md), and the Stage 1 development plan.

## Global Constraints

- Do not call a real GitHub Merge Queue or use real credentials in tests.
- Do not merge outside GitHub's native queue for an eligible repository.
- Track the exact approved 40-character PR head SHA.
- Unsupported repositories, missing configuration and service errors must remain distinguishable.
- An uncertain GitHub response must be reconciled before retrying so a PR is never queued or merged twice.
- Migration file name starts `db/021-`.

## Review Focus

- A user-owned repository must be classified unsupported rather than as a missing queue rule.
- A repository whose branch has no required checks must not enter the queue.
- A retry after an ambiguous enqueue failure must first read the PR state and reuse an existing queued/merged result.
- A conflict or merge-group CI failure must invalidate prior approval and force implementation, CI, independent review and renewed approval.
- A merged PR whose queue entry disappeared must still count as merged only through PR merge evidence.

---

### Task 1: Merge-queue domain and GitHub fixture client

**Files:**
- Create: `src/merge-queue.ts`
- Create: `src/github-merge-queue.ts`
- Test: `test/merge-queue.test.mjs`

**Interfaces:**
- Produces: `MergeQueueTarget`, `MergeQueueInspection`, `MergeQueueSnapshot`, `evaluateMergeQueueSnapshot`, `mergeConflictHandoff`, `runNativeMergeQueueLoop`, `githubMergeQueueProvider`.

- [x] **Step 1: Write failing tests**

Test that eligible/unsupported/configuration/service outcomes are distinct, enqueue uses `expectedHeadOid`, merge confirmation uses PR merge evidence, ambiguous enqueue retries do not enqueue twice, and conflict ordering reaches implementation → CI → independent review → renewed approval.

- [x] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test test/merge-queue.test.mjs`
Expected: FAIL because the modules do not exist.

- [x] **Step 3: Implement domain and provider**

Implement pure state evaluation and loop in `src/merge-queue.ts`; implement REST/GraphQL GitHub provider in `src/github-merge-queue.ts` with injected fetch support for fixtures.

- [x] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test test/merge-queue.test.mjs`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/merge-queue.ts src/github-merge-queue.ts test/merge-queue.test.mjs docs/superpowers/plans/2026-12-16-native-merge-queue.md
git commit -m "add native merge queue domain"
```

### Task 2: Durable evidence, store, API and activities

**Files:**
- Create: `db/021-merge-queue.sql`
- Create: `src/merge-queue-store.ts`
- Create: `src/merge-queue-activities.ts`
- Modify: `src/api.ts`, `src/activities.ts`, `compose.yaml`
- Test: `test/merge-queue.test.mjs`

**Interfaces:**
- Consumes: Task 1 provider/domain types.
- Produces: `pgMergeQueueStore`, `inMemoryMergeQueueStore`, `createMergeQueueActivities` with `mergeNativeApprovedPr` and `correctMergeQueueConflict`; API `GET /runs/:jiraKey/:run/merge-queue`.

- [x] **Step 1: Write failing tests**

Test store round-trips, activity evidence, no secret leakage, and API-ready persisted status transitions.

- [x] **Step 2: Run tests to verify they fail**

Expected: missing exports/migration behavior.

- [x] **Step 3: Implement migration, store, activity wiring and API endpoint**

Use restrictive event-writer grants as in approval/review migrations. Mount migration in Compose. Spread activities into `createActivities` and add the read endpoint.

- [x] **Step 4: Run tests**

Run targeted merge-queue tests, typecheck and lint.

- [x] **Step 5: Commit**

```bash
git add db/021-merge-queue.sql src/merge-queue-store.ts src/merge-queue-activities.ts src/api.ts src/activities.ts compose.yaml test/merge-queue.test.mjs
git commit -m "persist native merge queue evidence"
```

### Task 3: Lead workflow integration and documentation

**Files:**
- Modify: `src/workflows.ts`, `src/implementation.ts`, `package.json`
- Create: `docs/merge-queue.md`
- Test: `test/merge-queue.test.mjs`, existing workflow-adjacent tests

**Interfaces:**
- Consumes: activities from Task 2 and existing `refreshReviewedNativePr` / `runNativePrApprovalLoop` behavior.
- Produces: merge step behavior that returns conflicts through implementation and renewed approval before requeueing.

- [x] **Step 1: Write failing tests**

Add pure loop tests for repeated conflicts, approval rejection, CI/review failure, stale head renewal and uncertain reconciliation.

- [x] **Step 2: Run tests to verify they fail**

Expected: loop exports or workflow activity names missing.

- [x] **Step 3: Implement workflow integration**

At `merge-and-deploy`, validate approval readiness, invoke native queue merge, mechanically merge the current target branch during conflict correction, refresh CI/review, obtain fresh approval and retry. Fall back to simulation only when no native PR exists. Throw non-retryable configuration/unsupported failures.

- [x] **Step 4: Document and run verification**

Document fixture usage and operate docs in `docs/merge-queue.md`; add the test script to `package.json`. Run `npm run typecheck`, `npm run lint`, targeted tests, then full `npm test` if the local stack permits.

- [x] **Step 5: Commit**

```bash
git add src/workflows.ts package.json docs/merge-queue.md test/merge-queue.test.mjs
git commit -m "route approved pull requests through merge queue"
```
