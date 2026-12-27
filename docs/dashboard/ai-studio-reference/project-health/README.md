# AI Studio reference: Project Health & WIP

The developer chose AI Studio in the Project Health & WIP comparison (#49) and handed off the export at
[35HaRRy/pc-erwin](https://github.com/35HaRRy/pc-erwin/tree/5411dd0), commit `5411dd0`
(`refactor: pivot supervisor dashboard to project health and WIP`).

This directory contains unmodified copies of the active Pulse workspace files from that commit (`src/App.tsx`, `src/components/pulse/*`, `src/types/health*.ts`, `src/utils/healthWorkspaceLogic.ts`).

This directory is reference material only. The TypeScript projects (`tsconfig.json`, `tsconfig.dashboard.json`), the Vite build (`vite.config.ts`), and the Docker build context (`.dockerignore`) do not include it.

The production adaptation in `dashboard/src/ProjectHealthPage.tsx` adopts the Pulse design's verdict header, hairline 6-column / 2-column KPI strip, interactive 8-status proportional breakdown bar, above-the-fold attention triage, and focused `Overview` / `Attention` / `Projects` / `Runs` sub-views using the approved Classic Dashboard dark sky theme tokens (`dashboard/src/theme/tokens.css`), shared `Shell`/`Navigation`, and shared React components (`dashboard/src/components.tsx`). The prototype's sidebar rail, light mode, alternative palettes, preview state bar, and local sample data are not part of the production dashboard.
