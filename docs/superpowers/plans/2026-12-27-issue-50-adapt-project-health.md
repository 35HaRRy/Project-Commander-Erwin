# AI Studio Project Health & WIP Adaptation Plan (#50)

**Goal:** Adapt the Project Health & WIP overview screen (`/dashboard/health`) from the developer's selected AI Studio reference (`35HaRRy/pc-erwin@5411dd0`) while wiring all views to the production Fastify/PostgreSQL API, permissions, approved theme tokens, and shared React components.

**Architecture:** Keep the unmodified AI Studio reference files in `docs/dashboard/ai-studio-reference/project-health/` outside the TypeScript, Vite, and Docker runtime builds. Add pure verdict/filter/sort helpers in `src/dashboard-health-contract.ts`, adapt `dashboard/src/ProjectHealthPage.tsx` and `dashboard/src/styles.css` using `dashboard/src/theme/tokens.css` and `dashboard/src/components.tsx`, and keep `dashboard/src/health-api.ts` as the only API client.

**Spec:** GitHub issue #50, `docs/dashboard-design-workflow.md`, `docs/dashboard/ai-studio-prompts/project-health-and-wip.md`, `docs/dashboard/ai-studio-reference/project-health/`.

## Global Constraints

- No new npm dependency, database migration, or API route.
- Reference files remain outside the runtime build (`.dockerignore`, `tsconfig.dashboard.json`, `vite.config.ts`).
- Preserve approved Classic Dashboard dark sky theme tokens (`dashboard/src/theme/tokens.css`), shared `Shell`/`Navigation`, and shared components (`StatusLabel`, `Badge`, `GateBadge`, `DataTable`, `EvidenceCard`, `StateView`, `Icon`).
- Omit prototype-only chrome (preview state switcher, light mode, palette picker, sample data).
- Every `Open Task` action opens the exact production Task detail route (`/dashboard/tasks/<jiraKey>/<run>`).

## Review Focus

- Both overdue human decisions and stalled workflows are immediately visible above the fold at `1440x1000` on initial load without scrolling.
- Project switching (`All projects`, `ALPHA`, `BETA`) via header segmented controls and `Projects overview` stays synchronized with `?project=` and recalculates every KPI, status count, decision, stall, and delivery row.
- Empty state with an active project filter offers `Show all projects` recovery; stale snapshots display `.health-stale-banner` and recover on `Refresh`; error state offers `Retry`.
- Zero horizontal page overflow at `390x844` mobile with a 2-column KPI grid.
- Reference pair (`queue`, `task-detail`) and all other dashboard screens remain visually unchanged.

## Tasks

- [ ] **Task 1: Reference files.** Copy `35HaRRy/pc-erwin@5411dd0` reference files to `docs/dashboard/ai-studio-reference/project-health/` with provenance `README.md`.
- [ ] **Task 2: TDD unit & browser behavior tests (RED).** Add unit tests in `test/dashboard-ui.test.mjs` for `computeHealthVerdict`, `filterDeliveryOutcomes`, `sortDeliveryOutcomes`, and `computeRunsSubTabCounts`; extend `test/dashboard-health-behavior.test.mjs` for segmented project switching, sub-views (`Overview`, `Attention`, `Projects`, `Runs`), 8-status bar drill-down, Runs search/sort, and 390px mobile zero-overflow; watch them fail.
- [ ] **Task 3: Production adaptation (GREEN).** Implement helpers in `src/dashboard-health-contract.ts`, adapt `dashboard/src/ProjectHealthPage.tsx` and `dashboard/src/styles.css`, and verify `npm run typecheck`, `npm run lint`, and `npm run test:dashboard`.
- [ ] **Task 4: Compose & visual regression.** Run `docker compose up --build --wait`, verify `npm run test:dashboard-compose`, inspect desktop (`1440x1000`) and mobile (`390x844`) screenshots before and after, refresh committed snapshots in `docs/dashboard/reference/`, and verify `npm run test:dashboard-visual`.
- [ ] **Task 5: PR & CI.** Push branch, open PR with `Closes #50`, resolve CI and Devin Review findings.
