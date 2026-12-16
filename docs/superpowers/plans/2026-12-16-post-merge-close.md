# Post-merge Run Summary and Close Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close a confirmed merged Task exactly once with a durable Run summary, metrics, retro links, deployment waiting, and idempotent Jira synchronization.

**Architecture:** Add a post-merge domain module, PostgreSQL-backed store, GitHub/Jira adapters and Temporal activities. The Lead invokes the real path only when native implementation produced a merged PR; simulated Runs keep their existing behavior. A read-only API endpoint exposes the stored summary.

**Tech Stack:** TypeScript, Temporal activities/workflows, PostgreSQL, Fastify, node:test fixtures.

**Spec:** GitHub issue #23, `docs/stage-1-development.md` item 5, ADR-0004 lifecycle steps 9-11, and the PR-report/monitoring requirements in `docs/PC Erwin.md`.

## Global Constraints

- New behavior lives in new files except narrow seams in `src/activities.ts`, `src/workflows.ts`, `src/api.ts`, `src/worker.ts` and `package.json`.
- Migration file must be `db/024-post-merge.sql` to avoid the parallel issue #22 migration range.
- Fixtures only; no real credentials or network services.
- No new dependencies.
- Simulated eleven-step Compose behavior must remain unchanged.
- Jira close/comment operations must reconcile after ambiguous failures and never duplicate a close or lose the stored report.

## Review Focus

- Duplicate confirmed merge events must return the original result rather than recalculating or reclosing.
- A delayed confirmed merge event must reconcile to the same merge identity instead of creating a second post-merge record.
- Jira may already be Done when a retry starts; the retry must not transition it again but must still upsert the report comment.
- A comment POST may be ambiguous; retries must find the existing marked comment and update it rather than posting again.
- Tasks without the `deploy` label must skip deployment, while labelled Tasks wait for a terminal deployment result.

---

### Task 1: Post-merge domain and persistence

**Files:**
- Create: `src/post-merge.ts`
- Create: `src/post-merge-store.ts`
- Create: `db/024-post-merge.sql`
- Test: `test/post-merge.test.mjs`

**Interfaces:**
- Produces: `ConfirmedMergeEvent`, `PostMergeMetrics`, `PostMergeRecord`, `ingestConfirmedMerge`, `buildPostMergeMetrics`, `renderRunSummary`, `pgPostMergeStore`, `inMemoryPostMergeStore`.
- Consumes: verification, independent review, PR approval, merge queue, implementation, budget reservation and agent-task-proposal records.

- [ ] **Step 1: Write the failing tests**

Tests cover required metrics (lead time, exact human wait, CI/review rounds, changed files, spend, outcome), documentation/retro links, duplicate and delayed confirmed merge fixtures, and in-memory store persistence.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test test/post-merge.test.mjs`
Expected: FAIL because `dist/post-merge.js` and `dist/post-merge-store.js` do not exist.

- [ ] **Step 3: Implement domain, store and migration**

Use JSONB evidence columns in PostgreSQL, one primary key `(jira_key, run)`, and immutable merge-event identity validation. Compute human wait from exact PR approval round request/decision timestamps. Derive documentation changes from `README*`/`docs/**` files and retro proposals from stored agent proposals plus rework evidence.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test test/post-merge.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add db/024-post-merge.sql src/post-merge.ts src/post-merge-store.ts test/post-merge.test.mjs docs/superpowers/plans/2026-12-16-post-merge-close.md
git commit -m "add post-merge run summary domain"
```

### Task 2: GitHub deployment and Jira close adapters

**Files:**
- Create: `src/github-post-merge.ts`
- Create: `src/post-merge-activities.ts`
- Test: `test/post-merge.test.mjs`

**Interfaces:**
- Produces: `githubPostMergeProvider`, `jiraPostMergeClient`, `createPostMergeActivities` with `completePostMerge` and `closeMergedRun` activities.
- Consumes: Task 1 store/domain, merge queue confirmation, GitHub PR/files/deployments API, Jira issue transitions/comments API.

- [ ] **Step 1: Write the failing tests**

Fixture-backed tests cover confirmed merge/file collection, no-label deployment skip, labelled deployment waiting until success, ambiguous/duplicate Jira retry without a second transition or duplicate comment, and preservation of the stored report across failures.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test test/post-merge.test.mjs`
Expected: FAIL because the new adapters/activities do not exist.

- [ ] **Step 3: Implement adapters and activities**

GitHub reads a confirmed merged PR, changed filenames and deployment states. Jira checks current status before transition, finds marked close comments before posting, updates matching comments on retry, and writes sync state after the report is durable. Activity failures that may be transient remain retryable; validation failures are non-retryable.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && node --test test/post-merge.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/github-post-merge.ts src/post-merge-activities.ts test/post-merge.test.mjs
git commit -m "add post-merge close activities"
```

### Task 3: Workflow, API and configuration seams

**Files:**
- Modify: `src/activities.ts`
- Modify: `src/workflows.ts`
- Modify: `src/api.ts`
- Modify: `src/worker.ts`
- Modify: `package.json`
- Create: `docs/post-merge-close.md`
- Test: `test/post-merge.test.mjs`

**Interfaces:**
- Consumes: `completePostMerge(run, index, task)` and `closeMergedRun(run, index)` in the Lead workflow.
- Produces: `GET /runs/:jiraKey/:run/post-merge` and `npm run test:post-merge`.

- [ ] **Step 1: Write the failing tests**

Tests cover workflow-seam naming/type availability through built exports, the API route contract with a stored record, and configuration validation through worker-independent helper behavior where practical.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && node --test test/post-merge.test.mjs`
Expected: FAIL because the seam exports/routes are absent.

- [ ] **Step 3: Implement the seams**

At `post-merge`, process agent proposals first, then invoke the real completion path when a native PR exists; fall back to simulation when unavailable. At `close`, invoke idempotent Jira synchronization when a durable summary exists; otherwise simulate. Add the API endpoint and worker environment wiring reusing existing Jira/GitHub credentials. Document local/fixture behavior.

- [ ] **Step 4: Run focused verification**

Run: `npm run test:post-merge && npm run typecheck && npm run lint`
Expected: PASS with no errors.

- [ ] **Step 5: Commit**

```bash
git add src/activities.ts src/workflows.ts src/api.ts src/worker.ts package.json docs/post-merge-close.md test/post-merge.test.mjs
git commit -m "wire post-merge close into runs"
```

### Task 4: Full verification and review

**Files:**
- Modify only for review/CI findings.

- [ ] **Step 1: Run required verification**

Run: `npm run typecheck`, `npm run lint`, targeted tests, then Compose-backed applicable tests as time permits (`docker compose up --build --wait`, `npm run test:merge-queue`, `node --test test/compose.test.mjs`).
Expected: PASS; record exact outputs.

- [ ] **Step 2: Review the complete branch**

Perform the code-review pass against issue #23 acceptance criteria and the Review Focus list. Fix Critical/Important findings with tests.

- [ ] **Step 3: Rebase and final verification**

Run: `git fetch origin master && git rebase origin/master`, then rerun typecheck/lint/focused tests.
Expected: clean rebase and passing checks.

- [ ] **Step 4: Commit review fixes if any and open the PR**

PR body must contain `Closes #23`, evidence and reproduction commands.
