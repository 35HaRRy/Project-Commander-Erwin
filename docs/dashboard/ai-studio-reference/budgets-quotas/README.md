# AI Studio reference: Budgets & Provider Quotas

The developer chose AI Studio in the Budgets & Provider Quotas comparison (#52) and handed off the export at
[35HaRRy/pc-erwin](https://github.com/35HaRRy/pc-erwin/tree/671683f), commit `671683f`
(`feat: add Budgets & Provider Quotas dashboard view and state management`).

This directory contains unmodified copies of the active Budgets & Provider Quotas workspace files from that commit (`src/App.tsx`, `src/components/WorkspaceShell.tsx`, `src/components/views/*`, `src/types/*`, `src/utils/budgetsLogic.ts`).

This directory is reference material only. The TypeScript projects (`tsconfig.json`, `tsconfig.dashboard.json`), the Vite build (`vite.config.ts`), and the Docker build context (`.dockerignore`) do not include it.

The production adaptation in `dashboard/src/BudgetsQuotasPage.tsx` adopts the AI Studio design's 5-view progressive-disclosure workspace (`Overview`, `Quotas & Pace`, `Decisions`, `Blocked Waits`, `Budgets`), hairline 4-metric KPI strip (2x2 on 390px mobile), visual weekly quota tracks with pace allowance markers and hatched 20% interactive reserve zones, master-detail blocked reservation inspector, and focused weekly pace decision form using the approved Classic Dashboard dark sky theme tokens (`dashboard/src/theme/tokens.css`), shared `Shell`/`Navigation`, and shared React components (`dashboard/src/components.tsx`). The prototype's sidebar rail, light mode, alternative palettes, preview state bar, and local sample data are not part of the production dashboard.
