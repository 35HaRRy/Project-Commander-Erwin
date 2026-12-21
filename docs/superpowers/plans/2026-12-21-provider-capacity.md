# Provider Capacity and Weekly Spending Pace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Check provider capacity after budget approval using supported quota readings or token estimates, honor five-hour windows, reset times, and the weekly 20% interactive reserve, notify the operator on limits with wait or permitted billing-preserving fallback, and enforce all four weekly pace decisions, paused starts, ongoing work, and idempotent scheduled pace resets.

**Architecture:** Pure capacity, window, interactive reserve, weekly pace, and fallback selection logic live in `src/provider-capacity.ts`. PostgreSQL schema in `db/027-provider-capacity.sql` stores provider policies/usage, step capacity records, operator notifications, and idempotent weekly pace resets. Store logic lives in `src/provider-capacity-store.ts`, exposed via Fastify routes in `src/provider-capacity-api.ts` and registered in `src/api.ts`.

**Tech Stack:** TypeScript, Node.js 24, Fastify 5, PostgreSQL 18 (`pg`), Docker Compose, `node:test`.

**Spec:** GitHub issue #38, `docs/architecture/0009-budget-vs-provider-quota.md`, `docs/architecture/0006-llm-routing-and-escalation.md`, `docs/PC Erwin.md` (§6.1, §6.2, §9 S10), `docs/stage-1-development.md`.

## Global Constraints

- Zero new dependencies; use existing `fastify`, `pg`, Node 24 built-ins.
- Zero merge-conflict risk with parallel issues #23 (`db/024`) and #35 (`db/025`): use `db/027-provider-capacity.sql`, put new logic in new files, keep shared-file edits (`src/api.ts`, `compose.yaml`, `package.json`) small and isolated.
- Pre-step double check: budget reservation (`step_budget_reservations` with `status = 'reserved'`) must be approved before checking provider capacity.
- 20% of the weekly quota is strictly reserved for the operator's interactive sessions; agents never use it, even under `continue-past-pace`.
- Fallback preserves project provider allowlists, confidentiality (no free models), reviewer independence, and the operator's billing choice (`subscription` never silently switches to `paid-api`).
- Ongoing/running steps are never cut off when weekly pace is exceeded, paused, stopped, or reset.
- Scheduled weekly pace resets are idempotent per `(provider, nextWeekStartedAt)` and persist across API restarts.
- English docs, comments, commits, and PR. Fixtures only, no real credentials.

## Review Focus

- Attempting a provider capacity check without an approved (`reserved`) budget reservation: must reject with 409 (`budget-not-approved`).
- Choosing `continue-past-pace` when weekly usage approaches the 20% interactive reserve: pace check is bypassed, but the 20% interactive reserve still blocks agent usage and notifies the operator.
- Fallback candidate with `paid-api` billing when the primary request uses `subscription` billing: must be rejected (`billing-choice-mismatch`), falling back to a permitted `subscription` candidate or returning `wait` with `retryAfter`.
- Ongoing step completing after `stop-all-new-work` or after a scheduled weekly pace reset: step completes cleanly without error and without corrupting the new week's counters.
- Duplicate scheduled pace reset for the same `(provider, nextWeekStartedAt)` after container restart: returns `duplicate: true` and does not wipe usage accrued in the new week.

---

### Task 1: Pure provider capacity and weekly pace domain logic (`src/provider-capacity.ts`)

**Files:**
- Create: `src/provider-capacity.ts`
- Test: `test/provider-capacity.test.mjs`

**Interfaces:**
- Produces:
  - `FIVE_HOUR_WINDOW_MS`, `WEEK_WINDOW_MS`, `INTERACTIVE_RESERVE_PERCENT = 20`, `DEFAULT_PACE_BUFFER_PERCENT = 5`
  - `CapacitySource`, `CapacityBillingChoice`, `WorkPriority`, `WeeklyPaceDecision`, `PaceStatus`
  - `ProviderCapacityInputError`
  - `interactiveReserveTokens(weeklyLimitTokens: number): number`
  - `agentWeeklyLimitTokens(weeklyLimitTokens: number): number`
  - `elapsedWeekShare(weekStartedAt: Date, now: Date, weeklyResetAt?: Date): number`
  - `allowedPaceTokens(weeklyLimitTokens: number, weekStartedAt: Date, now: Date, paceBufferPercent: number, weeklyResetAt?: Date): number`
  - `evaluateProviderCapacity(input): ProviderCapacityEvaluation`
  - `selectPermittedFallback(input): FallbackSelectionResult`

- [ ] **Step 1: Write failing unit tests in `test/provider-capacity.test.mjs`**
- [ ] **Step 2: Run `npm run build && node --test test/provider-capacity.test.mjs` and confirm RED**
- [ ] **Step 3: Implement `src/provider-capacity.ts`**
- [ ] **Step 4: Re-run `npm run build && node --test test/provider-capacity.test.mjs` and confirm GREEN**

### Task 2: Database migration & PostgreSQL provider capacity store

**Files:**
- Create: `db/027-provider-capacity.sql`
- Create: `src/provider-capacity-store.ts`

**Interfaces:**
- Consumes: `src/provider-capacity.ts`
- Produces:
  - `pgProviderCapacityStore(pool: Pool)` with:
    - `configureProvider(input)`
    - `recordQuotaReading(input)`
    - `recordLimitError(input)`
    - `checkStepCapacity(input)`
    - `completeStepUsage(input)`
    - `recordPaceDecision(input)`
    - `resetWeeklyPace(input)`
    - `readOverview(provider?: string, now?: Date)`

- [ ] **Step 1: Write `db/027-provider-capacity.sql` with tables, constraints, indexes, and grants**
- [ ] **Step 2: Implement `src/provider-capacity-store.ts`**
- [ ] **Step 3: Run `npm run typecheck && npm run lint`**

### Task 3: Fastify API, Compose wiring, and Documentation

**Files:**
- Create: `src/provider-capacity-api.ts`
- Create: `docs/provider-capacity.md`
- Modify: `src/api.ts`, `compose.yaml`, `package.json`

**Interfaces:**
- Produces HTTP endpoints:
  - `PUT /provider-capacity/providers/:provider`
  - `POST /provider-capacity/providers/:provider/quota-reading`
  - `POST /provider-capacity/providers/:provider/limit-error`
  - `POST /provider-capacity/check`
  - `POST /provider-capacity/steps/:stepCheckId/complete`
  - `POST /provider-capacity/providers/:provider/pace-decision`
  - `POST /provider-capacity/pace-resets`
  - `GET /provider-capacity/overview`

- [ ] **Step 1: Implement `src/provider-capacity-api.ts`**
- [ ] **Step 2: Register routes and health checks in `src/api.ts`, mount `db/027-provider-capacity.sql` in `compose.yaml`, add `test:provider-capacity` in `package.json`**
- [ ] **Step 3: Document provider capacity and weekly pace in `docs/provider-capacity.md`**
- [ ] **Step 4: Run `npm run typecheck && npm run lint`**

### Task 4: Compose End-to-End Tests & Full Verification

**Files:**
- Create: `test/provider-capacity-compose.test.mjs`

- [ ] **Step 1: Write end-to-end Compose tests covering all acceptance criteria:**
  - Budget approval required before capacity check (409 without reserved budget)
  - Supported quota readings and token estimates with 5-hour windows, reset times, limit errors, and 20% weekly interactive reserve
  - Operator notifications on provider limits; wait vs permitted fallback keeping billing choices intact (subscription never switches to paid-api)
  - All 4 weekly pace decisions (`move-to-fallback`, `postpone-low-priority`, `continue-past-pace`, `stop-all-new-work`), paused starts, ongoing work finishing cleanly, and idempotent scheduled pace reset across container restart
- [ ] **Step 2: Run `docker compose up --build --wait`, `npm run test:provider-capacity`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:replay`**
- [ ] **Step 3: Verify clean git diff, rebase on `origin/master`, open PR with `Closes #38`, settle CI & Devin Review**
