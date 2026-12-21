# Shared Budgets Across Projects Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce global, project, Task, and step API-equivalent budgets across concurrent multi-project reservations with configurable 10–15% buffers, 80% warnings, once-only releases, observable idempotent monthly resets across restarts, and recorded initial ceilings and usage for tuning.

**Architecture:** Pure budget domain math and validation live in `src/shared-budget.ts`. PostgreSQL schema extensions in `db/026-shared-budgets.sql` add `initial_ceiling_micros`, `buffer_percent`, `step_ceiling_micros`, `billing_mode`, `current_period`, `budget_monthly_resets`, and `budget_period_usage_snapshots`. Concurrent enforcement, monthly resets, and tuning readouts live in `src/shared-budget-store.ts` and `src/budget-store.ts`, exposed via Fastify routes in `src/shared-budget-api.ts` and integrated into Temporal step reservation/settlement.

**Tech Stack:** TypeScript, Node.js 24, Fastify 5, PostgreSQL 18 (`pg`), Temporal, Docker Compose, `node:test`.

**Spec:** GitHub issue #37, `docs/architecture/0009-budget-vs-provider-quota.md`, `docs/PC Erwin.md` (§6.2, S10, tuning assumptions), `docs/stage-1-development.md`.

## Global Constraints

- Zero new dependencies; use existing `fastify`, `pg`, `@temporalio/*`, Node 24 built-ins.
- Zero merge-conflict risk with parallel issues #23 (`db/024`) and #35 (`db/025`): use `db/026-shared-budgets.sql`, put new logic in new files, keep shared-file edits (`src/api.ts`, `src/workflows.ts`, `src/activities.ts`, `compose.yaml`, `package.json`) small and isolated.
- API-equivalent cost (`tokens * API list price`) applies identically across `subscription` and `api` billing modes.
- Buffer is configurable between 10% and 15% inclusive; 80% warning fires before the buffer/ceiling blocks new work; legacy callers without a configured buffer keep existing behavior.
- Exhausted project stops its new Tasks only (other projects continue); exhausted global stops all new work; running steps are never cut off and always settle once.
- Monthly reset is idempotent per `(globalAccountId, nextPeriod)`, preserves active `reserved_micros` for running steps, and persists across restarts with tuning snapshots.
- English docs, comments, commits, and PR. Fixtures only, no real credentials.

## Review Focus

- Running step settles after a monthly reset: `reserved_micros` must decrement cleanly without going negative, and `spent_micros` must accrue to the new period without double-releasing.
- Duplicate monthly reset for the same `(globalAccountId, nextPeriod)` after a process restart: must return `duplicate: true` and never wipe spend accrued in the new period.
- Concurrent reservations across two projects sharing one global account: root-to-leaf locking (`global` → `project` → `task`) must prevent deadlocks and oversubscription beyond the global limit or buffer.
- Project A reaches its 10–15% buffer or 100% ceiling while Project B has headroom: new Tasks in Project A are blocked, new Tasks in Project B still reserve, and running Tasks/steps in Project A finish.
- Configuring `bufferPercent` outside 10–15 (e.g. 9 or 16) or negative ceilings/tokens: must reject with 400 / `BudgetInputError`.

---

### Task 1: Pure shared budget domain rules (`src/shared-budget.ts`)

**Files:**
- Create: `src/shared-budget.ts`
- Test: `test/shared-budget.test.mjs`

**Interfaces:**
- Produces:
  - `BudgetBillingMode = 'subscription' | 'api'`
  - `validateBufferPercent(value: number): number`
  - `bufferReserveMicros(ceilingMicros: number, bufferPercent: number): number`
  - `newWorkLimitMicros(ceilingMicros: number, bufferPercent: number): number`
  - `warningThresholdMicros(effectiveCeilingMicros: number): number`
  - `isWarningReached(committedMicros: number, effectiveCeilingMicros: number): boolean`
  - `isBufferReached(committedMicros: number, ceilingMicros: number, bufferPercent: number): boolean`
  - `chargeApiEquivalentUsage(input: { billingMode: BudgetBillingMode; usage: TokenUsage; price: TokenPrice; provider?: string; model?: string }): ApiEquivalentCharge`
  - `validatePeriodMonth(value: string): string`
  - `nextPeriodMonth(periodMonth: string): string`
  - `currentUtcPeriodMonth(now?: Date): string`

- [ ] **Step 1: Write failing unit tests in `test/shared-budget.test.mjs`**
- [ ] **Step 2: Run `npm run build && node --test test/shared-budget.test.mjs` and confirm RED**
- [ ] **Step 3: Implement `src/shared-budget.ts`**
- [ ] **Step 4: Re-run `npm run build && node --test test/shared-budget.test.mjs` and confirm GREEN**

### Task 2: Database migration & PostgreSQL shared budget store

**Files:**
- Create: `db/026-shared-budgets.sql`
- Create: `src/shared-budget-store.ts`
- Modify: `src/contracts.ts`, `src/budget-store.ts`

**Interfaces:**
- Consumes: `src/shared-budget.ts`, `src/budget.ts`, `src/contracts.ts`
- Produces:
  - `pgSharedBudgetStore(pool: Pool)` with:
    - `configureAccount(input)`
    - `reserveStep(input)` (delegates/extends hierarchical locking with `stepCeilingMicros`, `bufferPercent`, `billingMode`, running-vs-new Task rules)
    - `settleByReservationId(input)` (once-only settlement/release)
    - `resetMonthlyBudget(input)` (idempotent per `(globalAccountId, nextPeriod)`, preserves `reserved_micros`, records `budget_monthly_resets` and `budget_period_usage_snapshots`)
    - `readOverview(globalAccountId)` (accounts, balances, subscription vs API spend, resets, tuning records)

- [ ] **Step 1: Write `db/026-shared-budgets.sql` with schema extensions and grants for `event_writer`, `control_writer`, `event_reader`**
- [ ] **Step 2: Extend `src/contracts.ts` and `src/budget-store.ts` cleanly without breaking existing tests**
- [ ] **Step 3: Implement `src/shared-budget-store.ts`**
- [ ] **Step 4: Run `npm run typecheck && npm run lint`**

### Task 3: Fastify API, Temporal integration, Compose wiring, and Docs

**Files:**
- Create: `src/shared-budget-api.ts`
- Create: `docs/shared-budgets.md`
- Modify: `src/api.ts`, `src/activities.ts`, `src/workflows.ts`, `compose.yaml`, `package.json`

**Interfaces:**
- Produces HTTP endpoints:
  - `PUT /budgets/accounts/:accountId`
  - `POST /budgets/reservations`
  - `POST /budgets/reservations/:reservationId/settle`
  - `POST /budgets/resets`
  - `GET /budgets/overview`

- [ ] **Step 1: Implement `src/shared-budget-api.ts`**
- [ ] **Step 2: Register routes and health check in `src/api.ts`, wire `billingMode`/`step` handling in `src/activities.ts` and `src/workflows.ts`, mount `db/026-shared-budgets.sql` in `compose.yaml`, add `test:shared-budget` in `package.json`**
- [ ] **Step 3: Document shared budgets in `docs/shared-budgets.md`**
- [ ] **Step 4: Run `npm run typecheck && npm run lint`**

### Task 4: Compose End-to-End Tests & Full Verification

**Files:**
- Create: `test/shared-budget-compose.test.mjs`

- [ ] **Step 1: Write end-to-end Compose tests covering all acceptance criteria:**
  - API-equivalent charging across `subscription` and `api` modes
  - Configurable 10–15% buffer and 80% warning
  - Step, Task, Project, and Global limits under concurrent multi-project reservations
  - Exhausted project stops its new Tasks only while other projects proceed and running steps finish
  - Exhausted global limit stops new work across all projects while running steps finish
  - Once-only release and idempotent monthly reset across container restarts (`docker compose restart api`)
  - Recorded initial ceilings and usage snapshots for later tuning
- [ ] **Step 2: Run `docker compose up --build --wait`, `npm run test:shared-budget`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:replay`**
- [ ] **Step 3: Verify clean git diff, rebase on `origin/master`, open PR with `Closes #37`, settle CI & Devin Review**
