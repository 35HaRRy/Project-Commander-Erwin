# Dashboard Theme and Component Baseline Implementation Plan

**Goal:** Publish the chosen AI Studio Classic Dashboard theme tokens, reusable React components (navigation, tables, status labels, approval dialogs), reference screenshots, and visual regression baseline review gate for subsequent dashboard screens.

**Architecture:** Define canonical theme tokens (`color`, `type`, `spacing`, `radii`), the eight Task statuses, and the baseline manifest validator in `src/dashboard-baseline.ts` so both the Vite dashboard and Node test suite share one source of truth. Mirror CSS custom properties in `dashboard/src/theme/tokens.css` imported by `dashboard/src/styles.css`. Publish reusable React components (`Navigation`/`Shell`, `DataTable`, `StatusLabel`/`GateBadge`, `ApprovalDialog`) in `dashboard/src/components.tsx` (used directly by `dashboard/src/App.tsx` and showcased with all states at `/dashboard/baseline?fixture=baseline`). Enforce human review of intentional baseline screenshot updates in `scripts/capture-dashboard.mjs` and verify manifest integrity and reproducibility in `test/dashboard-visual.test.mjs`.

**Tech Stack:** TypeScript, React 19, Vite 6, Fastify 5, Node.js test runner, Headless Chrome.

**Spec:** GitHub issue #20, `docs/dashboard-design-workflow.md`, `docs/stage-1-development.md`, `docs/PC Erwin.md` §4.1.

## Global Constraints

- No new npm dependencies, database migrations, or API routes.
- Accept either a completed AI Studio adaptation or an explicitly skipped adaptation after selection of the working pair.
- Keep `docs/dashboard/ai-studio-reference/` outside the runtime build.
- Preserve existing queue and Task detail decision semantics and visual appearance from #19.
- Visual regression tests must use fixed synthetic data and fixed time (`2026-12-16T12:00:00.000Z`).

## Review Focus

- CSS custom properties in `dashboard/src/theme/tokens.css` must stay in exact sync with `dashboardThemeTokens` in `src/dashboard-baseline.ts`.
- Baseline manifest validation must accept both `adaptationStatus: 'completed'` (AI Studio) and `adaptationStatus: 'skipped'` (working UI with explicit reason), and reject incomplete or contradictory states.
- `DataTable` must scroll horizontally inside its wrapper rather than causing document overflow at 390px mobile width.
- `ApprovalDialog` in `variant="dialog"` must expose `role="dialog"` / `aria-modal="true"`, close on Escape/backdrop/cancel, and preserve rejection-reason validation and locked-control behavior.
- `scripts/capture-dashboard.mjs` must refuse to overwrite `docs/dashboard/reference/` unless explicit baseline-review approval (`--approve-baseline-update` or `APPROVE_BASELINE_UPDATE=1`) and a review reason are supplied, while still allowing unguarded temp-dir captures for `test/dashboard-visual.test.mjs`.

## Tasks

- [ ] **Task 1: Theme tokens and baseline provenance contract** (`src/dashboard-baseline.ts`, `dashboard/src/theme/tokens.css`, `dashboard/src/styles.css`, `tsconfig.dashboard.json`, `test/dashboard-ui.test.mjs`).
- [ ] **Task 2: Reusable React components and baseline showcase** (`dashboard/src/components.tsx`, `dashboard/src/App.tsx`, `dashboard/src/styles.css`, `test/dashboard-behavior.test.mjs`).
- [ ] **Task 3: Reference screenshots, baseline manifest, review gate, and baseline guide** (`scripts/capture-dashboard.mjs`, `docs/dashboard/reference/baseline-manifest.json`, `docs/dashboard/reference/baseline-components-*.png`, `docs/dashboard/baseline.md`, `test/dashboard-visual.test.mjs`).
- [ ] **Task 4: Full verification, PR creation, CI and Devin Review** (`npm run typecheck`, `npm run lint`, `docker compose up --build --wait`, `npm test`, `npm run test:replay`).
