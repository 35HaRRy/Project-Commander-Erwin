# AI Studio Prompt & Reference Checklist — Budgets & Provider Quotas (#52)

- **Comparison issue:** [#52](https://github.com/35HaRRy/Project-Commander-Erwin/issues/52)
- **Working UI:** [#51](https://github.com/35HaRRy/Project-Commander-Erwin/issues/51) (PR [#103](https://github.com/35HaRRy/Project-Commander-Erwin/pull/103))
- **Visual baseline:** [#20](https://github.com/35HaRRy/Project-Commander-Erwin/issues/20) (PR [#98](https://github.com/35HaRRy/Project-Commander-Erwin/pull/98)) — **AI Studio Classic Dashboard (dark mode, sky palette)**
- **Conditional adaptation issue:** [#53](https://github.com/35HaRRy/Project-Commander-Erwin/issues/53) (only starts if AI Studio wins and the developer hands off reference files; close as skipped if the working UI wins)
- **AI Studio URL:** https://aistudio.google.com/

---

## 1. Reference Checklist

### A. Approved reference images to attach in AI Studio

Attach these committed baseline captures from `docs/dashboard/reference/` alongside the prompt so AI Studio stays within the approved visual language:

- [ ] `docs/dashboard/reference/queue-desktop.png` (`1440x1000`) — approved Classic Dashboard shell, topbar navigation, dark sky palette, and table typography
- [ ] `docs/dashboard/reference/task-detail-desktop.png` (`1440x1000`) — approved card layout, badges, evidence panels, and inline form styling
- [ ] `docs/dashboard/reference/baseline-components-desktop.png` (`1440x1000`) — approved shared components (`Navigation`, `DataTable`, `StatusLabel`, `Badge`, `GateBadge`, `ApprovalDialog`, `OutcomeNotice`)
- [ ] `docs/dashboard/reference/budgets-quotas-desktop.png` (`1440x1000`) — current working Budgets & Provider Quotas screen (populated state)
- [ ] `docs/dashboard/reference/budgets-quotas-mobile.png` (`390x844`) — current working Budgets & Provider Quotas screen (mobile layout)
- [ ] `docs/dashboard/reference/budgets-quotas-empty-desktop.png` (`1440x1000`) — empty budget and quota state (`No budget or provider quota data yet`)
- [ ] `docs/dashboard/reference/budgets-quotas-stale-desktop.png` (`1440x1000`) — stale snapshot warning banner (`Budget and quota snapshot may be stale`)

*(Mobile empty and stale reference captures are also committed at `docs/dashboard/reference/budgets-quotas-empty-mobile.png` and `docs/dashboard/reference/budgets-quotas-stale-mobile.png` for mobile side-by-side comparison.)*

### B. Verification checklist for side-by-side comparison

Compare the working UI (`/dashboard/budgets?fixture=budgets|empty|stale|loading|error`) and the AI Studio prototype at matching viewport sizes (`1440x1000` desktop and `390x844` mobile):

- [ ] **Visual consistency:** Uses the exact approved dark-mode sky theme tokens (colors, typography, spacing, radii) and shared `Shell` / `Navigation` header (`Human queue`, `Project health`, active `Budgets & Quotas`, `Agents & Subscriptions`).
- [ ] **Measured vs. estimated quota comparison:** Immediately distinguish `claude-code` (**Measured** from live provider reading at `2026-12-16 11:56:00 UTC`) from `codex` (**Estimated** from local token accounting, no provider reading recorded yet), including 5-hour window usage, weekly agent cap (80% after 20% interactive reserve), weekly pace allowance (`60% week elapsed +5% buffer`), and reset times.
- [ ] **Blocked reservation inspection:** Inspect all three blocked reservations (`ALPHA-108` Run 1 Step 5 `implement`, `BETA-42` Run 2 Step 7 `independent-review`, `ALPHA-101` Run 1 Step 4 `plan`) and verify the inspector shows classification, axis & scope, requested/increase dollars or estimated step tokens, automatic retry timestamp (when timed wait), and the matching action button.
- [ ] **Timed wait vs. approval distinction:** Clearly separate self-resolving **Timed wait** (`codex` / `BETA-42` — 5-hour window full `300k / 300k`, auto-resumes at `2026-12-16 15:00:00 UTC`, no human approval needed) from **Approval required** blocks (`ALPHA-108` task budget ceiling needing `+$2.00` human approval, and `ALPHA-101` / `claude-code` weekly pace exceeded `1.24M / 1.04M` needing one of four weekly pace decisions).
- [ ] **Weekly pace decision & pending decision drill-down:** Submit a weekly pace decision for `claude-code` across all four valid choices (`Move to fallback`, `Postpone low priority`, `Continue past pace`, `Stop all new work`) with required supervisor actor validation, and verify every `Open pending decision` / `Decide weekly pace` / `Open pace decision` / `Open Task` link targets the exact destination (`/dashboard/tasks/ALPHA-108/1`, `#pace-decision-claude-code`, `/dashboard/tasks/BETA-42/2`).
- [ ] **Project filtering & exact totals:** Switch cleanly between `All projects`, `ALPHA`, and `BETA` and confirm daily spend (`$36.20` / `$24.80` / `$11.40`), monthly spend (`$148.50` / `$108.50` / `$40.00`), remaining project budgets (`$59.50` alert / `$5.50` alert / `$54.00` healthy), remaining global budget (`$89.50`), approval vs. timed-wait counts (`2 approvals · 1 timed wait` / `2 approvals · 0 timed waits` / `0 approvals · 1 timed wait`), filtered budget hierarchy accounts, blocked reservations, and pending decisions.
- [ ] **Alternate states:** Exercise `loading`, `empty` (`No budget or provider quota data yet`), `error` (`Budgets and quotas unavailable` with `Retry`), and `stale` (`Budget and quota snapshot may be stale`, `2026-12-16 11:40:00 UTC` with `Refresh` clearing the warning).
- [ ] **Accessibility & mobile:** Keyboard-navigable controls, visible focus states, `aria-current="page"` on active nav, `role="progressbar"` with `aria-valuenow`/`aria-valuemax` on quota bars, `role="status"` announcements, semantic table headers (`scope="col"`), and zero horizontal page overflow at `390x844`.

---

## 2. Ready-to-Paste English Prompt for Google AI Studio

Copy everything inside the block below and paste it into https://aistudio.google.com/ together with the reference images listed in Section 1A.

````text
Build an interactive React + TypeScript prototype for the **Budgets & Provider Quotas** screen of **PC Erwin** (an automated software delivery control plane). Use local synthetic sample data only (no backend calls).

### 1. Visual Language & Strict Theme Constraints
Match the exact visual language shown in the attached approved baseline screenshots (**PC Erwin Classic Dashboard — dark mode, sky palette**). Do not invent a new palette, light theme, or unrelated chrome. Use these exact CSS custom properties / values:

- **Color tokens**
  - `--bg: #020617` (page background)
  - `--panel: #0f172a` (card/surface background)
  - `--line: #1e293b`, `--line-strong: #334155` (borders)
  - `--text: #f1f5f9`, `--text-soft: #cbd5e1`, `--muted: #94a3b8`
  - `--accent: #0ea5e9`, `--accent-text: #38bdf8`, `--accent-fill: #0369a1`, `--accent-surface: #082f49`, `--accent-line: #075985`
  - `--success-text: #6ee7b7`, `--success-fill: #047857`, `--success-surface: #022c22`, `--success-line: #065f46`
  - `--warning-text: #fbbf24`, `--warning-surface: #451a03`, `--warning-line: #92400e`
  - `--danger-text: #fda4af`, `--danger-fill: #be123c`, `--danger-surface: #4c0519`, `--danger-line: #9f1239`
  - `--pr-text: #a5b4fc`, `--pr-surface: #1e1b4b`, `--pr-line: #3730a3`
- **Typography tokens**
  - `--font-sans: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`
  - `--mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` (use for USD amounts, token counts, percentages, Jira keys, project keys, account IDs, provider slugs, and timestamps)
  - `--text-xs: 0.6875rem`, `--text-sm: 0.75rem`, `--text-md: 0.875rem`, `--text-base: 16px`, `--text-lg: 1.25rem`
- **Spacing & radii tokens**
  - `--space-1: 0.375rem`, `--space-2: 0.75rem`, `--space-3: 1rem`, `--space-4: 1.25rem`
  - `--radius-sm: 0.25rem`, `--radius-md: 0.5rem`, `--radius-lg: 0.75rem`, `--radius-full: 999px`

### 2. Shared Component Rules
Preserve the shared component semantics from the approved baseline:
- **Shell & Navigation:** Top header with `PE` brand mark, `PC Erwin` / `Supervision dashboard`, and primary navigation links: `Human queue`, `Project health`, `Budgets & Quotas` (active, `aria-current="page"`), and `Agents & Subscriptions`.
- **Tables (`DataTable`):** Structured tables inside an overflow-safe wrapper so mobile viewports (`390x844`) never overflow horizontally. Support highlighted attention rows (for the currently inspected blocked reservation and for `Exhausted` / `Buffer reached` budget accounts).
- **Badges & Status Labels (`Badge`):**
  - Quota source: `Measured` (accent `--accent-*`) vs `Estimated` (neutral).
  - Wait classification: `Approval required` (danger `--danger-*`) vs `Timed wait` (warning `--warning-*`).
  - Pace status: `Pace approval needed` (danger), `Within pace` (success `--success-*`), `Decided: <option>` (accent).
  - Budget account status: `Exhausted` (danger), `Buffer reached` (warning), `Warning (>=80%)` (warning), `Healthy` (success).
  - Pending decision kinds: `Budget approval` (accent), `Weekly pace` (warning), `Task gate` (accent).
  - Scope & billing tags: `global` (accent), `project` / `task` / `subscription` / project keys (neutral mono).
- **Cards (`EvidenceCard`), Notices (`OutcomeNotice`), & State views (`StateView`):** Consistent bordered panels with icon + heading + right-aligned meta badges, inline `role="status"` outcome notices for pace decision submissions/validation errors, and dedicated `loading`, `empty`, and `error` state views.

### 3. Supervisor Goal & Layout Exploration Focus
The supervisor tracks daily and monthly API-equivalent spend (subscription + API split) and remaining budgets across global, project, and Task hierarchies, compares **Measured** vs. **Estimated** provider quotas on independent budget and capacity axes, inspects blocked reservations, immediately distinguishes self-resolving **Timed waits** from **Approval required** blocks, records weekly pace decisions, and opens the relevant pending decision directly.

Within the approved visual language above, **explore layout and interaction improvements** over the attached working UI:
1. **Above-the-fold hierarchy & balanced provider cards (`1440x1000`):** In the current working UI, the expanded inline `Weekly pace decision required` form inside `claude-code`'s card makes the `Provider capacity & weekly pace` section fill the entire desktop viewport—leaving empty vertical space under `codex` and pushing `Blocked reservations & waits`, `Pending budget & pace decisions`, and `Budget hierarchy & remaining balances` below the fold. Explore a tighter above-the-fold arrangement (for example, keeping both provider cards compact and balanced, with the weekly pace decision either triggered via an inline toggle/drawer/modal or docked cleanly alongside pending decisions) so both provider quotas AND blocked reservations / pending decisions are visible with minimal or no scrolling.
2. **Visual Measured vs. Estimated & pace/reserve meter clarity:** Make the trust distinction between **Measured** (live provider reading + timestamp) and **Estimated** (local token accounting, no reading yet) unmistakable at a glance. On the weekly quota bar, visually mark the **weekly pace allowance line** (`1.04M` for `claude-code`, `780k` for `codex`) and the **20% interactive reserve** (`400k` / `300k` out of total weekly `2M` / `1.5M`) directly on or alongside the progress track instead of burying them in small caption text.
3. **Unmistakable Timed Wait vs. Approval Required & side-by-side reservation inspector:** Make it effortless to separate self-resolving **Timed waits** (`codex` / `BETA-42`, auto-resumes `15:00:00 UTC`, no human action needed) from **Approval required** blocks (`ALPHA-108` `+$2.00` task budget ceiling, `ALPHA-101` / `claude-code` weekly pace exceeded). Explore an ergonomic reservation inspector (e.g. split master-detail pane or slide-over panel) so selecting any row keeps the row context, classification explanation, exact numbers, and primary `Open pending decision` / `Open pace decision` / `Open Task` CTA visible together.
4. **Responsive mobile ergonomics (`390x844`):** In the current working UI, four full-width stacked KPI cards fill the entire first mobile screen before any provider quota or alert appears. Explore a compact 2x2 KPI grid on mobile and clean responsive cards/tables with zero horizontal page overflow.

### 4. Fixed Synthetic Sample Data (Fixed Clock: `2026-12-16T12:00:00.000Z`)
Use this exact synthetic dataset so both candidates can be compared side by side:

- **Thresholds & snapshot metadata:**
  - Fixed current clock: `2026-12-16 12:00:00 UTC` (`2026-12-16T12:00:00.000Z`)
  - Period month: `2026-12`; Day UTC: `2026-12-16`
  - Stale snapshot threshold: `5m` (stale fixture timestamp: `2026-12-16 11:40:00 UTC`)
  - Projects: `ALPHA`, `BETA`
- **Spend summary by project filter (must recalculate accurately when switching projects):**
  - **All projects:** Daily spend `$36.20` (`Sub $30.60 · API $5.60`) · Monthly spend `$148.50` (`Sub $118.50 · API $30.00`) · Active reserved `$12.00` · Remaining project budgets `$59.50` (alert state: `Buffer or ceiling reached — new work paused`) · Remaining global budget `$89.50` (`2 approvals · 1 timed wait`)
  - **`ALPHA`:** Daily spend `$24.80` (`Sub $19.20 · API $5.60`) · Monthly spend `$108.50` (`Sub $84.50 · API $24.00`) · Active reserved `$6.00` · Remaining `ALPHA` budget `$5.50` (alert state: `Buffer or ceiling reached — new work paused`) · Remaining global budget `$89.50` (`2 approvals · 0 timed waits`)
  - **`BETA`:** Daily spend `$11.40` (`Sub $11.40 · API $0.00`) · Monthly spend `$40.00` (`Sub $34.00 · API $6.00`) · Active reserved `$6.00` · Remaining `BETA` budget `$54.00` (healthy: `Active reserved: $6.00`) · Remaining global budget `$89.50` (`0 approvals · 1 timed wait`)
- **Provider capacity & weekly pace (2 providers — 1 Measured, 1 Estimated):**
  1. `claude-code` · billing: `subscription` · source: **Measured** (`Measured from provider reading at 2026-12-16 11:56:00 UTC.`) · wait classification: **Approval required** · pace status: **Pace approval needed** (`awaiting-decision`)
     - 5-hour window: `410k / 500k` (`90k left`), resets `2026-12-16 14:00:00 UTC`
     - Weekly agent cap (80% after 20% interactive reserve): `1.24M / 1.6M` (`360k left`), total weekly limit `2M`, interactive reserve `400k`
     - Weekly pace allowance: `1.04M` (`60% week elapsed +5% buffer`), week started `2026-12-12 06:00:00 UTC`, resets `2026-12-19 06:00:00 UTC`
     - Running steps: `1` · Tracked steps: `4` (All), `3` (`ALPHA`), `1` (`BETA`)
     - Weekly pace decision options (4):
       - `Move to fallback` — "Route new steps to the first permitted fallback provider while preserving billing choice."
       - `Postpone low priority` — "Defer low-priority work until weekly reset while normal, high, and critical steps continue."
       - `Continue past pace` — "Allow new work past the weekly pace line while still protecting the 5-hour window and 20% interactive reserve."
       - `Stop all new work` — "Pause all new step starts on this provider until the next weekly reset. Running steps finish cleanly."
  2. `codex` · billing: `subscription` · source: **Estimated** (`Estimated from local token accounting (no provider reading recorded yet).`) · wait classification: **Timed wait** · pace status: **Within pace** (`within-pace`)
     - 5-hour window: `300k / 300k` (`0 left`, full/danger bar), resets `2026-12-16 15:00:00 UTC` (`Auto-wait until 2026-12-16 15:00:00 UTC (no approval needed)`)
     - Weekly agent cap (80% after 20% interactive reserve): `640k / 1.2M` (`560k left`), total weekly limit `1.5M`, interactive reserve `300k`
     - Weekly pace allowance: `780k` (`60% week elapsed +5% buffer`), week started `2026-12-12 06:00:00 UTC`, resets `2026-12-19 06:00:00 UTC`
     - Running steps: `0` · Tracked steps: `2` (All), `1` (`ALPHA`), `1` (`BETA`)
- **Blocked reservations & waits (3 total — 2 Approval required, 1 Timed wait):**
  1. `ALPHA-108` · Run `1` · Step `5` (`implement`) · project `ALPHA` · **Approval required** · Budget axis (`task:ALPHA-108`, `claude-code`, `subscription`) · reason: `Task budget ceiling` (`Needs +$2.00 approval`) · summary: `Task ceiling reached ($15.00). Step reservation requires +$2.00 human budget approval.` · requested `$3.50` (`+$2.00 needed`), committed `$15.00` / ceiling `$15.00` · recorded `2026-12-16 11:20:00 UTC` · action: `Open pending decision` (`/dashboard/tasks/ALPHA-108/1`)
  2. `BETA-42` · Run `2` · Step `7` (`independent-review`) · project `BETA` · **Timed wait** · Provider quota axis (`codex`, `subscription`) · reason: `5-hour window full` (`Auto-resumes at 2026-12-16 15:00:00 UTC`) · summary: `Codex 5-hour estimated token window is full. Work waits automatically until reset — no human approval needed.` · estimated step tokens `65k` · automatic retry after `2026-12-16 15:00:00 UTC` · recorded `2026-12-16 11:35:00 UTC` · action: `Open Task` (`/dashboard/tasks/BETA-42/2`)
  3. `ALPHA-101` · Run `1` · Step `4` (`plan`) · project `ALPHA` · **Approval required** · Provider quota axis (`claude-code`, `subscription`) · reason: `Weekly pace exceeded` (`Awaiting operator decision`) · summary: `Claude Code weekly spend exceeded elapsed-week pace (1.24M / 1.04M allowed). Choose one of four pace actions.` · estimated step tokens `90k` · recorded `2026-12-16 11:42:00 UTC` · action: `Open pace decision` (`#pace-decision-claude-code`)
- **Pending budget & pace decisions (3 total):**
  1. `Budget approval` · `Task budget increase for ALPHA-108` · scope `ALPHA` · waiting `40m` (requested `2026-12-16 11:20:00 UTC`) · reason: `Step 5 (implement) requires +$2.00 above the $15.00 Task ceiling.` · action: `Open pending decision` (`/dashboard/tasks/ALPHA-108/1`)
  2. `Weekly pace` · `Weekly pace decision for claude-code` · scope `provider:claude-code` (shown in All, `ALPHA`, and `BETA` since it is provider-wide) · waiting `18m` (requested `2026-12-16 11:42:00 UTC`) · reason: `Weekly usage (1.24M tokens) is ahead of elapsed-week pace allowance (1.04M tokens).` · action: `Decide weekly pace` (`#pace-decision-claude-code`)
  3. `Task gate` · `Reviewed PR #73 for BETA-42` · scope `BETA` · waiting `3h` (requested `2026-12-16 09:00:00 UTC`) · reason: `Reviewed PR #73 passed CI and independent review and awaits human approval.` · action: `Open pending decision` (`/dashboard/tasks/BETA-42/2`)
- **Budget hierarchy & remaining balances (5 accounts in All; `global:stage1` + matching project/task accounts when filtered):**
  1. `global` · `global:stage1` · spent `$148.50` (`Sub $118.50 · API $30.00`) · reserved `$12.00` · remaining `$89.50` of `$250.00` (`64% used`) · buffer `10% ($25.00)` · status `Healthy`
  2. `project` · `project:ALPHA` (Parent: `global:stage1`) · spent `$108.50` (`Sub $84.50 · API $24.00`) · reserved `$6.00` · remaining `$5.50` of `$120.00` (`95% used`) · buffer `10% ($12.00)` · status `Buffer reached` (highlighted row)
  3. `project` · `project:BETA` (Parent: `global:stage1`) · spent `$40.00` (`Sub $34.00 · API $6.00`) · reserved `$6.00` · remaining `$54.00` of `$100.00` (`46% used`) · buffer `10% ($10.00)` · status `Healthy`
  4. `task` · `task:ALPHA-108` (Parent: `project:ALPHA`) · spent `$13.50` (`Sub $11.00 · API $2.50`) · reserved `$1.50` · remaining `$0.00` of `$15.00` (`100% used`) · buffer `None` · status `Exhausted` (highlighted row)
  5. `task` · `task:BETA-42` (Parent: `project:BETA`) · spent `$6.20` (`Sub $6.20 · API $0.00`) · reserved `$1.80` · remaining `$4.00` of `$12.00` (`67% used`) · buffer `None` · status `Healthy`

### 5. Required Interactive Workflows & State Transitions
Implement all of the following interactions using local React state:

1. **Compare Measured vs. Estimated provider quotas & record a weekly pace decision:**
   - Display both `claude-code` (`Measured`) and `codex` (`Estimated`) with their 5-hour and weekly meters, interactive reserve, pace allowance, and reset times.
   - Allow submitting a weekly pace decision for `claude-code` (4 options, required `Supervisor` actor defaulting to `supervisor`, optional `Reason`). Reject blank actor with an inline `Decision incomplete` error notice (`"Supervisor actor is required."`). On valid submit, update `claude-code` to `Decided: <selected option>`, clear its `Approval required` badge, and show a success `OutcomeNotice` (with an option to reset in the prototype bar).
2. **Inspect blocked reservations & distinguish Timed Wait from Approval Required:**
   - Clicking `Inspect` (or selecting a row) in `Blocked reservations & waits` updates the reservation inspector immediately (`aria-pressed` on the active button, highlighted row).
   - For `BETA-42` (`Timed wait`), clearly show: `"Timed wait — resumes automatically after reset, no human approval required"`, axis `Provider quota (codex)`, estimated step tokens `65k`, automatic retry after `2026-12-16 15:00:00 UTC`, and `Open Task detail`.
   - For `ALPHA-108` (`Approval required`), clearly show: `"Human approval required — blocked until an operator decides"`, axis `Budget (task:ALPHA-108)`, requested `$3.50 (+$2.00 needed)`, and `Open pending decision`.
   - For `ALPHA-101` (`Approval required`), clearly show: `"Human approval required — blocked until an operator decides"`, axis `Provider quota (claude-code)`, estimated step tokens `90k`, and `Open pace decision`.
3. **Open the relevant pending decision:**
   - Clicking `Open pace decision` / `Decide weekly pace` focuses or scrolls to the `claude-code` weekly pace decision controls (`#pace-decision-claude-code`).
   - Clicking `Open pending decision` or `Open Task` for `ALPHA-108` (`/dashboard/tasks/ALPHA-108/1`) or `BETA-42` (`/dashboard/tasks/BETA-42/2`) opens a local Task decision preview drawer/modal displaying the exact target route, `jiraKey`, `Run`, `projectKey`, decision reason, and a `Close` / `Back to Budgets & Quotas` action (Escape key supported).
4. **Filter by project:**
   - Provide a `Project` filter (`All projects`, `ALPHA`, `BETA`) that immediately updates all four KPI cards, provider active step counts, blocked reservations (auto-selecting the first visible blocked reservation in the inspector), pending decisions (retaining global `provider:claude-code`), and the budget hierarchy table (retaining `global:stage1` plus matching project/task accounts).
5. **Refresh & Prototype State Switcher (for side-by-side comparison):**
   - Include a small, unobtrusive prototype-only state bar (clearly labelled `Prototype preview state` so it can be ignored during production adaptation) to toggle between:
     - `Populated` (default dataset above)
     - `Loading` (`StateView` spinner: `"Loading budgets and provider quotas"` — `"Fetching daily and monthly spend, remaining budgets, provider capacity, and weekly pace from Fastify."`)
     - `Empty` (`StateView` empty: `"No budget or provider quota data yet"` — `"Configure a shared budget account or provider capacity policy to track spend and quota."`)
     - `Error` (`StateView` error: `"Budgets and quotas unavailable"` — `"The Fastify API could not load budget and provider quota data. Retry once the local stack is healthy."` with `Retry` button returning to `Populated`)
     - `Stale snapshot` (warning banner at top with `role="status"`: `"Budget and quota snapshot may be stale — Spend or provider quota readings may have changed since this snapshot was captured. Refresh to inspect the latest balances. Last snapshot: 2026-12-16 11:40:00 UTC."` plus `Refresh` button restoring `Populated` and clearing the banner)

### 6. Viewports & Accessibility
- Verify clean layout at **1440x1000 (desktop)** and **390x844 (mobile)** with zero horizontal page overflow.
- Use semantic HTML (`<header>`, `<nav>`, `<main>`, `<section>`, `<table>` with `scope="col"`, `<dl>`, `<label>` associations), `role="progressbar"` with `aria-label`, `aria-valuenow`, and `aria-valuemax` on quota meters, keyboard-accessible controls and modals/drawers (Escape to close, visible focus rings), `aria-current="page"` on active navigation, and `role="status"` announcements for stale banners and pace decision feedback.
````

---

## 3. Recording the Developer's Decision on Issue #52

After running the prompt in Google AI Studio and comparing matching screenshots (`1440x1000` and `390x844`), behavior, and accessibility side by side, record the decision in a comment on [#52](https://github.com/35HaRRy/Project-Commander-Erwin/issues/52):

```markdown
### Comparison Decision — Budgets & Provider Quotas (#52)

- **Winner:** [Working UI (#51) | AI Studio alternative]
- **Rationale:** <Key layout, clarity, interaction, or accessibility reasons>
- **Screenshots / Link:** <Attached matching desktop 1440x1000 & mobile 390x844 captures or AI Studio link>
- **Next step for #53:**
  - If **Working UI** wins: close #53 as skipped (no export or file import required).
  - If **AI Studio** wins: manually add the selected reference files outside the runtime build (e.g. `docs/dashboard/ai-studio-reference/budgets-quotas/`), record their path/commit here, and proceed to #53.
```
