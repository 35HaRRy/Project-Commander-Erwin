# Run Recovery and Jira Edits Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the supervisor recover blocked or failed Runs (`continue`, `restart-from-plan`, `cancel`) through Slack or Jira, treat `continue` after a budget block as explicit extra-budget approval, and handle Jira description edits, cancellations, and reopens safely while independent workflows keep progressing.

**Architecture:** Isolate all new domain logic, persistence, activities, and HTTP wiring into dedicated modules (`src/run-recovery.ts`, `src/jira-edits.ts`, `src/run-recovery-store.ts`, `src/run-recovery-activities.ts`, `src/run-recovery-api.ts`) backed by additive migration `db/025-run-recovery-jira-edits.sql`. Wire into `src/workflows.ts` behind `patched('run-recovery-and-jira-edits')` so existing Temporal histories replay deterministically with zero extra activities on normal runs.

**Tech Stack:** TypeScript, Node.js (`node:test`), Temporal TypeScript SDK, Fastify, PostgreSQL, Docker Compose.

**Spec:** GitHub issue #35 (`docs/stage-1-development.md`, `docs/PC Erwin.md` S4 & S5, ADR-0004, ADR-0009, ADR-0011).

## Global Constraints

- Migration number is `db/025-run-recovery-jira-edits.sql` (parallel PRs own `db/024` and `db/026`).
- Zero new npm dependencies; fixtures only, no real external credentials.
- Preserve 100% compatibility with existing tests and `npm run test:replay`.
- Use glossary terms (`Task`, `Lead`, `Run`) consistently in code, docs, and tests.
- English docs, comments, commits, and PR.

## Review Focus

- Late Slack or Jira recovery replies arriving after a checkpoint was already resolved or after the Run ended must return `stale` without mutating budget or workflow state.
- Retrying `continue` after a budget block must never double-approve extra budget (`decisionId` idempotency in `task_budget_decisions` + `command_id` idempotency in `run_recovery_commands`).
- Duplicate or concurrent Jira reopen webhooks (with the same `changelog.id` or different timestamps) must allocate only one new Run number per `(jira_key, previous_run)`.
- A Jira description change arriving mid-step must not interrupt the running step; it must replan only after the current step finishes, and duplicate description webhooks must not trigger duplicate replans.
- A blocked or failed Run waiting on supervisor recovery must never block independent Runs on other Tasks from completing.

---

### Task 1: Pure Recovery & Jira Edit Domain Modules (TDD)

**Files:**
- Create: `src/run-recovery.ts`
- Create: `src/jira-edits.ts`
- Test: `test/run-recovery.test.mjs`

**Interfaces:**
- Produces:
  - `recoveryCommands`, `RecoveryCommand`, `RecoveryChannel`, `CheckpointKind`, `RunCheckpoint`, `RecoveryBinding`, `RecoveryCommandInput`, `RecoveryCommandResult`, `recoveryUpdateName`, `jiraEditSignalName`, `JiraEditSignal`
  - `parseJiraRecoveryLabel(labels, previousLabels?)`
  - `parseRecoveryBinding(raw)`
  - `buildRecoverySlackMessage(notification)`
  - `classifyJiraEditEvent(event, runField)`

- [ ] **Step 1: Write failing unit tests in `test/run-recovery.test.mjs`** covering recovery label parsing, Slack binding validation, recovery Slack DM construction, and Jira edit classification (description change, cancellation, reopen, recovery label, duplicate/no-op edits).
- [ ] **Step 2: Run `npm run build && node --test test/run-recovery.test.mjs`** to verify RED.
- [ ] **Step 3: Implement `src/run-recovery.ts` and `src/jira-edits.ts`**.
- [ ] **Step 4: Run `npm run build && node --test test/run-recovery.test.mjs`** to verify GREEN.
- [ ] **Step 5: Commit**.

### Task 2: Database Migration & Recovery Store

**Files:**
- Create: `db/025-run-recovery-jira-edits.sql`
- Create: `src/run-recovery-store.ts`
- Modify: `compose.yaml` (mount `db/025-run-recovery-jira-edits.sql`)

**Interfaces:**
- Produces: `pgRunRecoveryStore(pool)` with `openCheckpoint`, `readCheckpoint`, `readActiveCheckpoint`, `resolveCheckpoint`, `recordCommand`, `readCommand`, `recordEvent`, `readRunRecovery`, `allocateReopenRun`, `listReopens`.

- [ ] **Step 1: Write `db/025-run-recovery-jira-edits.sql`** with `run_recovery_checkpoints`, `run_recovery_commands`, `run_recovery_events`, `jira_task_reopens` and least-privilege grants for `event_reader`, `event_writer`, `control_writer`.
- [ ] **Step 2: Implement `src/run-recovery-store.ts`** with advisory locks and idempotency guarantees.
- [ ] **Step 3: Mount `db/025-run-recovery-jira-edits.sql` in `compose.yaml`**.
- [ ] **Step 4: Run `npm run typecheck && npm run lint`**.
- [ ] **Step 5: Commit**.

### Task 3: Temporal Activities, Workflow Wiring, Slack & Jira Webhooks, and API

**Files:**
- Create: `src/run-recovery-activities.ts`
- Create: `src/run-recovery-api.ts`
- Modify: `src/contracts.ts`
- Modify: `src/activities.ts`
- Modify: `src/slack-decision.ts`
- Modify: `src/jira-webhook.ts`
- Modify: `src/workflows.ts`
- Modify: `src/api.ts`
- Modify: `package.json`

- [ ] **Step 1: Add unit tests in `test/run-recovery.test.mjs`** for Slack `recovery:*` button interactions (signature, supervisor check, accepted/duplicate/stale responses) and Jira webhook edit routing (description change, cancel, reopen, recovery label).
- [ ] **Step 2: Run tests to verify RED**.
- [ ] **Step 3: Implement `src/run-recovery-activities.ts`, `src/run-recovery-api.ts`, and minimal isolated edits to shared files**.
- [ ] **Step 4: Run `npm run typecheck && npm run lint && npm run build && node --test test/run-recovery.test.mjs test/slack-decision.test.mjs test/jira-intake.test.mjs`** to verify GREEN.
- [ ] **Step 5: Commit**.

### Task 4: End-to-End Docker Compose Integration Tests & Documentation

**Files:**
- Create: `test/run-recovery-compose.test.mjs`
- Create: `docs/run-recovery-jira-edits.md`

- [ ] **Step 1: Write `test/run-recovery-compose.test.mjs`** exercising:
  1. Budget block -> `continue` via Slack (explicit extra-budget approval) + safe retry (no double approval) + late reply (`stale`) + independent workflow progressing concurrently.
  2. Failed step -> `continue` via Jira label AND `restart-from-plan` via Slack + late reply (`stale`) + independent workflow progressing concurrently.
  3. Jira description change mid-Run -> current step finishes, then replans from `plan` with updated description and completes; duplicate description webhook does not double-replan.
  4. Jira cancellation (and Slack `cancel` recovery command) -> cancels active Run and cleans up/marks artifacts idempotently.
  5. Jira reopen from terminal status -> allocates new Run number once even under duplicate and concurrent reopen webhooks.
- [ ] **Step 2: Bring up Compose (`docker compose up --build --wait`) and run `npm run test:recovery`**.
- [ ] **Step 3: Run full verification suite: `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:replay`, `npm run test:slack-compose`**.
- [ ] **Step 4: Write `docs/run-recovery-jira-edits.md` and commit**.
