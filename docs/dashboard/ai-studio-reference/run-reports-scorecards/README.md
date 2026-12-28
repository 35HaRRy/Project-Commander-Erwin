# AI Studio reference: Run Reports & Role Scorecards

The developer chose AI Studio in the Run Reports & Role Scorecards comparison (#55) and handed off the export at
[35HaRRy/pc-erwin](https://github.com/35HaRRy/pc-erwin/tree/b2ead52), commit `b2ead52`
(`feat: transform dashboard focus from budgets to run reports and scorecards`).

This directory contains unmodified copies of the active Run Reports & Role Scorecards workspace files from that commit (`src/App.tsx`, `src/components/studio/*`, `src/types/reports.ts`, `src/types/theme.ts`, `src/utils/reportsLogic.ts`).

This directory is reference material only. The TypeScript projects (`tsconfig.json`, `tsconfig.dashboard.json`), the Vite build (`vite.config.ts`), and the Docker build context (`.dockerignore`) do not include it.

The production adaptation in `dashboard/src/RunReportsPage.tsx` adopts the AI Studio design's 4-view progressive-disclosure workspace (`Overview`, `Runs & Usage`, `Role Scorecard`, `Routing Change`), hairline 4-metric KPI strip (2x2 on 390px mobile), focal routing proposal highlight, compact `Runs in scope` strip, collapsible snapshot and shadow routing metadata, `Runs & Usage` sub-tabs (`All runs`, `Usage by role`, `Usage by model` with cost share bars), `Role Scorecard` sub-tabs (`Performance matrix` and side-by-side model swap comparison), focused `Routing Change` diff view, and slide-over `Run & PR Evidence` drawer (`Summary & time` with stacked lead-time breakdown bar, `PR & findings`, and `Step usage`) using the approved Classic Dashboard dark sky theme tokens (`dashboard/src/theme/tokens.css`), shared `Shell`/`Navigation`, and shared React components (`dashboard/src/components.tsx`). The prototype's sidebar rail, light mode, alternative palettes, preview state bar, and local sample data are not part of the production dashboard.
