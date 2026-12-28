# Budgets & Provider Quotas AI Studio Adaptation Plan (#53)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Adapt `dashboard/src/BudgetsQuotasPage.tsx` from the developer's approved AI Studio reference (`35HaRRy/pc-erwin@671683f`) while keeping the reference files outside the runtime build, preserving the approved Classic Dashboard dark sky theme tokens, shared `Shell`/`Navigation` and shared React components, and wiring all views and actions to the real Fastify/PostgreSQL production API.

**Architecture:** Archive the unmodified AI Studio Budgets & Provider Quotas reference files under `docs/dashboard/ai-studio-reference/budgets-quotas/`. Add pure, testable weekly quota bar geometry and sub-tab filtering helpers to `src/dashboard-budgets-contract.ts` using TDD. Refactor `dashboard/src/BudgetsQuotasPage.tsx` into the five progressive-disclosure views (`Overview`, `Quotas & Pace`, `Decisions`, `Blocked Waits`, `Budgets`) backed by `readBudgetsQuotas`, `submitPaceDecision`, and `readConfig`, styled strictly with `dashboard/src/theme/tokens.css` variables in `dashboard/src/styles.css`.

**Tech Stack:** TypeScript, React 19, Vite, Fastify, PostgreSQL, Node test runner, headless Chrome CDP visual regression.

**Spec:** GitHub issue #53, `docs/dashboard-design-workflow.md`, `docs/dashboard/ai-studio-prompts/budgets-and-provider-quotas.md`.

## Global Constraints
- Reference files live strictly under `docs/dashboard/ai-studio-reference/budgets-quotas/` (excluded from `tsconfig.json`, `tsconfig.dashboard.json`, `vite.config.ts`, `.dockerignore`).
- Use only the approved Classic Dashboard dark sky theme tokens (`dashboard/src/theme/tokens.css`) and shared components (`Shell`, `Navigation`, `DataTable`, `Badge`, `EvidenceCard`, `Icon`, `StateView`).
- Never alter shared styles that could shift unrelated baseline screens (`queue`, `task-detail`, `baseline-components`, `agents-settings`, `project-health`, `run-reports`).
- Zero horizontal overflow at `390x844` mobile and clean above-the-fold layout at `1440x1000` desktop.

## Review Focus
1. Weekly quota bar geometry when `weeklyLimitTokens` is 0 or usage exceeds total limit — clamp percentages cleanly to `[0, 100]` without `NaN`.
2. Project filter switching (`All projects` / `ALPHA` / `BETA`) when the previously selected blocked reservation is filtered out — fall back to the first visible reservation or `null`.
3. Weekly pace decision form submission with empty/whitespace supervisor actor — show inline `role="status"` validation error without calling API.
4. Provider-wide weekly pace decision recorded via real Fastify `POST /api/dashboard/budgets/pace-decision` with `x-dashboard-token` — reload live snapshot and reflect `Decided: <label>`.
5. Visual regression on all 38 committed reference screenshots — only the 6 `budgets-quotas-*.png` captures change intentionally; all other 32 captures remain within baseline thresholds.

---

### Task 1: Archive AI Studio Reference Files
- Copy unmodified active Budgets & Provider Quotas files from `35HaRRy/pc-erwin@671683f` into `docs/dashboard/ai-studio-reference/budgets-quotas/` with a `README.md`.

### Task 2: Add Budgets Workspace Contract Helpers (TDD)
- Add failing unit tests in `test/dashboard-ui.test.mjs` for `computeWeeklyQuotaBarGeometry`, `filterBlockedReservationsByWaitKind`, `filterBudgetAccountsByScopeTab`, and `filterPendingDecisionsByKind`.
- Implement helpers in `src/dashboard-budgets-contract.ts` and verify tests pass.

### Task 3: Adapt `BudgetsQuotasPage.tsx` and `styles.css`
- Implement the 5-view progressive-disclosure layout (`Overview`, `Quotas & Pace`, `Decisions`, `Blocked Waits`, `Budgets`), compact 4-metric hairline KPI strip (2x2 on 390px mobile), visual weekly pace marker & 20% hatched interactive reserve zone, master-detail reservation inspector distinguishing Timed wait vs Approval required, and real Fastify API pace decision form.

### Task 4: Update Behavior Tests & Verify Visual Regression
- Expand `test/dashboard-budgets-behavior.test.mjs` to test all 5 views, measured vs estimated comparison, blocked reservation inspection, timed wait vs approval, weekly pace decision validation & submission, project filtering, pending decision navigation, alternate states, and 390px mobile zero horizontal overflow.
- Capture and inspect screenshots at `1440x1000` and `390x844`, confirm non-budgets screens are unaffected, refresh the `budgets-quotas-*.png` baselines with `APPROVE_BASELINE_UPDATE=1`, and run `npm run test:dashboard-visual`.

### Task 5: Full Verification, PR, CI & Review
- Run `npm run typecheck`, `npm run lint`, `npm run test:dashboard`, `npm run test:dashboard-compose`, and `npm run test:dashboard-visual`.
- Open PR with `Closes #53`, update GitHub issue labels, and verify CI and Devin Review are green.
