# Risk Plan Approval and Test Writer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Gate risk-labelled Tasks on current-plan approval and record independently written failing acceptance tests before implementation.

**Architecture:** Add an isolated acceptance-test writer domain, ACP adapter, durable store and migration `db/018-acceptance-tests.sql`. The Lead invokes the writer only after the exact approved plan hash is recorded and before any Implementer path; ordinary native Tasks keep the existing path while subagent-driven work is explicitly kept off the native Implementer path.

**Tech Stack:** TypeScript, Temporal, Node.js test runner, PostgreSQL, Docker isolated builds, ACP.

**Spec:** GitHub issue #32, `docs/stage-1-development.md` extending-the-pilot high-risk work, ADR-0004, ADR-0005 and ADR-0007.

## Global Constraints

- New behavior lives in new files; shared files receive only small registration/script/include additions.
- Migration is `db/018-acceptance-tests.sql`; no migration number below 018 is touched.
- No new dependencies or external credentials.
- English code, tests, commits, docs and PR.
- Public seams under test: acceptance-test catalog/write-scope domain API, acceptance-test store API, Test writer activity API, Lead lifecycle ordering through Compose/Slack tests, HTTP evidence endpoint.
- The Test writer receives the planner specification and acceptance criteria, never implementation state, and may write only acceptance test files under `test/acceptance/<JIRA-KEY>/`.

## Review Focus

- A stale plan approval must not unlock a different plan hash.
- A rejection must carry a reason and stop before Test writer or implementation.
- A Test writer write outside `test/acceptance/<JIRA-KEY>/` or a non-test filename must be refused before publication.
- A stored acceptance-test run with zero failing tests must not satisfy the gate.
- Ordinary low-risk Tasks must not pay for or be blocked by the risk-only Test writer.

---

### Task 1: Acceptance-test domain and durable store

**Files:**
- Create: `src/test-writer.ts`
- Create: `src/test-writer-store.ts`
- Create: `db/018-acceptance-tests.sql`
- Test: `test/test-writer.test.mjs`

**Interfaces:**
- Produces: `acceptanceTestWriteScope(jiraKey)`, `validateAcceptanceTestWrites(jiraKey, writes)`, `createSimulatedAcceptanceTestCatalog(plan)`, `sha256Text(text)`.
- Types: `AcceptanceTestWrite { path, content }`, `AcceptanceTestCatalog { files, failingTests }`, `AcceptanceTestRunRecord`.
- Store methods: `saveRun(run, input)`, `readRun(run, planSha256?)`, `readLatestRun(run)`.

- [x] **Step 1: Write failing tests for scope validation, simulated failing-test catalog shape and in-memory store immutability**
- [x] **Step 2: Run `npm run build && node --test test/test-writer.test.mjs` and verify failure because the modules do not exist**
- [x] **Step 3: Implement the domain validation, deterministic simulated catalog, in-memory store and PostgreSQL store**
- [x] **Step 4: Add migration `db/018-acceptance-tests.sql` with one row per Run/plan hash, positive failing-test count and reader/writer grants**
- [x] **Step 5: Run focused tests and verify pass**
- [x] **Step 6: Commit**

### Task 2: Test writer ACP adapter and activity

**Files:**
- Create: `src/claude-test-writer.ts`
- Create: `src/test-writer-activities.ts`
- Modify: `src/activities.ts` (one import, one spread registration only)
- Modify: `test/fixtures/fake-acp-agent.mjs` (test-writer fixture profile only)
- Test: `test/test-writer.test.mjs`

**Interfaces:**
- Consumes: Task 1 domain/store interfaces and existing `TaskPlanRecord` / `ProducedTaskPlan` types.
- Produces: `runClaudeCodeTestWriter(options)` returning staged scoped writes and failing-test declarations; `createTestWriterActivities(pool, config)` exposing `writeAcceptanceTests(run, index, produced)`.
- Activity result: stored `AcceptanceTestRunRecord`; activity retries reuse the row for the same plan hash.

- [x] **Step 1: Write failing tests proving the fixture can write an acceptance test, cannot write production code, publishes only validated test files and records isolated-build failure evidence**
- [x] **Step 2: Run focused tests and verify failure**
- [x] **Step 3: Implement host-mediated staged writes, scoped publication, optional isolated build execution, activity persistence and simulated fallback**
- [x] **Step 4: Run focused tests and verify pass**
- [x] **Step 5: Commit**

### Task 3: Lead lifecycle gate and evidence endpoint

**Files:**
- Modify: `src/workflows.ts` (small proxy addition and implement-step gate only)
- Modify: `src/api.ts` (store construction and one GET endpoint only)
- Modify: `src/worker.ts` (optional Test writer ACP environment parsing only)
- Modify: `test/compose.test.mjs`
- Modify: `test/slack-compose.test.mjs`
- Test: `test/test-writer.test.mjs`

**Interfaces:**
- Consumes: `writeAcceptanceTests` from Task 2 and existing `plan-approval` decision binding.
- Produces: `GET /runs/:jiraKey/:run/acceptance-tests` returning the latest stored record or 404.

- [x] **Step 1: Write failing lifecycle tests for approval, reasoned rejection, stale revision rejection, Test-writer-before-implement ordering, no Test writer for ordinary Tasks and no native Implementer for subagent-driven risky work**
- [x] **Step 2: Run focused tests and verify failure**
- [x] **Step 3: Implement the exact-plan-hash approval check, risk-only writer invocation before implementation, native-path guard and evidence endpoint**
- [x] **Step 4: Run focused unit tests and verify pass**
- [x] **Step 5: Run Compose/Slack lifecycle tests and fix integration failures**
- [x] **Step 6: Commit**

### Task 4: Documentation, verification, review and PR

**Files:**
- Create: `docs/acceptance-test-writer.md`
- Modify: `docs/clarity-task-planning.md` (small risk-work update only)
- Modify: `package.json` (focused test script/include only)
- Create/modify only fixes required by verification or review.

- [ ] **Step 1: Document workflow, evidence endpoint, write scope, worker configuration and migration application**
- [ ] **Step 2: Run typecheck, lint, focused tests, full tests, fresh-volume Compose verification and applicable replay tests**
- [ ] **Step 3: Rebase on master and inspect merge-conflict surface against PR #73 and PR #76**
- [ ] **Step 4: Run branch code review and fix Critical/Important findings with TDD**
- [ ] **Step 5: Open PR with `Closes #32`; move issue labels through pr-created/reviewing**
- [ ] **Step 6: Wait for CI and Devin Review; fix and verify**
