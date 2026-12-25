# PC Erwin Dashboard Theme and Component Baseline

This baseline defines the shared visual language, theme tokens, reusable React components, reference screenshots, and visual regression review rules for all PC Erwin dashboard screens.

## Provenance

Per [Dashboard design and selection](../dashboard-design-workflow.md), the baseline accepts either:
- a **completed AI Studio adaptation** after selecting AI Studio in the initial pair comparison, or
- an **explicitly skipped adaptation** with a recorded reason when the developer selects the working UI.

For Stage 1, the developer selected **AI Studio Classic Dashboard (dark mode, sky palette)** in issue #18 and completed the adaptation in issue #19 (PR #97). The unmodified handoff stays outside the runtime build in `docs/dashboard/ai-studio-reference/`. The active provenance record lives in `docs/dashboard/reference/baseline-manifest.json` and is validated by `validateBaselineManifest` in `src/dashboard-baseline.ts`.

## Theme Tokens

Theme tokens for **color**, **type**, **spacing**, and **radii** are published in two synchronized places:
- CSS custom properties: `dashboard/src/theme/tokens.css` (imported by `dashboard/src/styles.css`)
- Typed TypeScript contract: `dashboardThemeTokens` in `src/dashboard-baseline.ts`

Unit tests in `test/dashboard-ui.test.mjs` verify that every token in `dashboardThemeTokens` matches its CSS custom property in `dashboard/src/theme/tokens.css`.

## Reusable React Components

All subsequent screens import shared UI primitives from `dashboard/src/components.tsx`:

- **Navigation:** `Shell` and `Navigation` (`NavItem[]` with `id`, `label`, `href`, `active`, and optional `badge`). Active items set `aria-current="page"`.
- **Tables:** `DataTable<T>` (`DataTableColumn<T>[]`, `rows`, `rowKey`, `highlightRow`, `loading`, `emptyTitle`, `emptyBody`). Wrapped in an overflow-safe container so mobile viewports (390px) never overflow horizontally.
- **Status labels:** `StatusLabel`, `Badge`, `GateBadge`, and `statusTone`. Covers all eight canonical Task statuses from `docs/PC Erwin.md` §4.1 (`Ready`, `In Progress`, `Awaiting Human`, `Waiting`, `Blocked`, `Failed`, `Done`, `Cancelled`) plus CI/review/timeline outcomes.
- **Approval dialogs:** `ApprovalDialog` and `OutcomeNotice`. Supports `variant="panel"` (inline decision panel in Task detail) and `variant="dialog"` (accessible modal with `role="dialog"`, `aria-modal="true"`, backdrop/Escape dismissal). Preserves first-valid-reply-wins semantics, required rejection reasons, and locked controls for duplicate/stale answers.

A deterministic fixture gallery at `/dashboard/baseline?fixture=baseline` exercises the theme tokens and reusable components in their states.

## Reference Screenshots and Visual Regression Review

Reference captures live in `docs/dashboard/reference/` and are indexed with SHA-256 digests in `docs/dashboard/reference/baseline-manifest.json`. All captures use fixed synthetic data and fixed time (`2026-12-16T12:00:00.000Z`) at desktop (`1440x1000`) and mobile (`390x844`) viewports:

- Human queue: `queue-desktop.png`, `queue-mobile.png`
- Task detail: `task-detail-desktop.png`, `task-detail-mobile.png`
- Alternate states: `state-loading-*`, `state-empty-*`, `state-error-*`, `state-stale-*`
- Component baseline showcase: `baseline-components-desktop.png`, `baseline-components-mobile.png`

Run visual regression checks against the running stack:

```bash
npm run test:dashboard-visual
```

Updating committed reference screenshots requires an intentional human review of the visual differences. `scripts/capture-dashboard.mjs` refuses to overwrite `docs/dashboard/reference/` unless review approval and a reason are provided explicitly:

```bash
APPROVE_BASELINE_UPDATE=1 \
BASELINE_UPDATE_REASON="Describe the reviewed visual change" \
npm run capture:dashboard
```
