# AI Studio reference: Agents & Subscriptions

The developer chose AI Studio in the Agents & Subscriptions comparison (#28) and handed off the export at
[35HaRRy/pc-erwin](https://github.com/35HaRRy/pc-erwin/tree/fd8c6c4), commit `fd8c6c4`
(`feat(agents): add core types, mock data, and validation logic`).

This directory contains unmodified copies of the active Agents & Subscriptions workspace files from that commit (`src/App.tsx`, `src/components/agents/*`, `src/data/agentsData.ts`, `src/types/agents.ts`, `src/utils/agentsLogic.ts`, `src/utils/agentsLogic.test.ts`).

This directory is reference material only. The TypeScript projects (`tsconfig.json`, `tsconfig.dashboard.json`), the Vite build (`vite.config.ts`), and the Docker build context (`.dockerignore`) do not include it.

The production adaptation in `dashboard/src/AgentsSettingsPage.tsx` adopts the AI Studio design's 3-tab progressive-disclosure workspace (`Subscription accounts`, `Role assignments`, `Routing PR history`), compact header controls (`Project` scope switcher, `Operator actor`, `Refresh`), prominent `When changes take effect` timing notices, slide-over `Connect subscription account` drawer with billing authorization cards and keyboard focus trapping, 3-column role binding cards with inline override toggles and `Restore inheritance` controls, project policy restrictions panel, and focused routing PR submission and history views using the approved Classic Dashboard dark sky theme tokens (`dashboard/src/theme/tokens.css`), shared `Shell`/`Navigation`, and shared React components (`dashboard/src/components.tsx`). The prototype's sidebar rail, light mode toggle, preview state switcher, and local sample data are not part of the production dashboard.
