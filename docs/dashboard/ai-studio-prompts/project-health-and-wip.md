# AI Studio Prompt & Reference Checklist — Project Health & WIP (#49)

- **Comparison issue:** [#49](https://github.com/35HaRRy/Project-Commander-Erwin/issues/49)
- **Working UI:** [#48](https://github.com/35HaRRy/Project-Commander-Erwin/issues/48) (PR [#101](https://github.com/35HaRRy/Project-Commander-Erwin/pull/101))
- **Visual baseline:** [#20](https://github.com/35HaRRy/Project-Commander-Erwin/issues/20) (PR [#98](https://github.com/35HaRRy/Project-Commander-Erwin/pull/98)) — **AI Studio Classic Dashboard (dark mode, sky palette)**
- **Conditional adaptation issue:** [#50](https://github.com/35HaRRy/Project-Commander-Erwin/issues/50) (only starts if AI Studio wins and the developer hands off reference files; close as skipped if the working UI wins)
- **AI Studio URL:** https://aistudio.google.com/

---

## 1. Reference Checklist

### A. Approved reference images to attach in AI Studio

Attach these committed baseline captures from `docs/dashboard/reference/` alongside the prompt so AI Studio stays within the approved visual language:

- [ ] `docs/dashboard/reference/queue-desktop.png` (`1440x1000`) — approved Classic Dashboard shell, topbar navigation, dark sky palette, and table typography
- [ ] `docs/dashboard/reference/task-detail-desktop.png` (`1440x1000`) — approved card layout, badges, evidence panels, and Task detail conventions
- [ ] `docs/dashboard/reference/baseline-components-desktop.png` (`1440x1000`) — approved shared components (`Navigation`, `DataTable`, `StatusLabel`, `Badge`, `GateBadge`, `ApprovalDialog`, `OutcomeNotice`)
- [ ] `docs/dashboard/reference/project-health-desktop.png` (`1440x1000`) — current working Project Health & WIP screen (populated state)
- [ ] `docs/dashboard/reference/project-health-mobile.png` (`390x844`) — current working Project Health & WIP screen (mobile layout)
- [ ] `docs/dashboard/reference/project-health-empty-desktop.png` (`1440x1000`) — empty project activity state (`No project activity yet`)
- [ ] `docs/dashboard/reference/project-health-stale-desktop.png` (`1440x1000`) — stale snapshot warning banner (`Project health snapshot may be stale`)

*(Mobile empty and stale reference captures are also committed at `docs/dashboard/reference/project-health-empty-mobile.png` and `docs/dashboard/reference/project-health-stale-mobile.png` for mobile side-by-side comparison.)*

### B. Verification checklist for side-by-side comparison

Compare the working UI (`/dashboard/health?fixture=health|empty|stale|loading|error`) and the AI Studio prototype at matching viewport sizes (`1440x1000` desktop and `390x844` mobile):

- [ ] **Visual consistency:** Uses the exact approved dark-mode sky theme tokens (colors, typography, spacing, radii) and shared `Shell` / `Navigation` header (`Human queue`, active `Project health`, `Agents & Subscriptions`).
- [ ] **Project switching:** Switch cleanly between `All projects`, `ALPHA` (`acme/alpha-service`), and `BETA` (`acme/beta-platform`) via both the header project selector and the Projects overview table, updating all KPI cards, status counts, waiting decisions, stalled Runs, and delivery outcomes accurately.
- [ ] **Overdue decision discovery:** Immediately spot the overdue human decision `BETA-42` Run 2 (`PR approval`, `1d 2h` elapsed wait, marked `Overdue`, >= 24h threshold) distinct from within-SLA `ALPHA-101` Run 1 (`Plan approval`, `1h 30m`, `Within SLA`).
- [ ] **Stuck workflow discovery:** Immediately spot the stalled workflow `ALPHA-108` Run 1 (`lead/ALPHA-108/1`, step `implement` / `runImplementation`, `Delayed heartbeat`, `12m` heartbeat age, `42m` elapsed, `2` alerts).
- [ ] **Delivery rates & Task counts:** Verify exact counts and rates in every scope — All projects (`Active WIP: 4`, `7 Tasks across 7 Runs`, First-pass CI `25%` [1/4], Merge `67%` [2/3], Escalation `43%` [3/7]), `ALPHA` (`Active WIP: 2`, `4 Tasks`, First-pass CI `0%` [0/2], Merge `50%` [1/2], Escalation `50%` [2/4]), and `BETA` (`Active WIP: 2`, `3 Tasks`, First-pass CI `50%` [1/2], Merge `100%` [1/1], Escalation `33%` [1/3]) — plus all 8 canonical Task statuses (`Ready`, `In Progress`, `Awaiting Human`, `Waiting`, `Blocked`, `Failed`, `Done`, `Cancelled`).
- [ ] **Open the correct Task:** Every `Open Task` action across Waiting Decisions, Stalled Workflows, and Delivery Outcomes opens the exact matching Task and Run (`/dashboard/tasks/BETA-42/2`, `/dashboard/tasks/ALPHA-101/1`, `/dashboard/tasks/ALPHA-108/1`, `/dashboard/tasks/BETA-40/1`, `/dashboard/tasks/BETA-39/1`, `/dashboard/tasks/ALPHA-95/1`, `/dashboard/tasks/ALPHA-99/1`).
- [ ] **Alternate states:** Exercise `loading`, `empty` (`No project activity yet`), `error` (`Project health unavailable` with `Retry`), and `stale` (`Project health snapshot may be stale`, `2026-12-16 11:42:00 UTC` with `Refresh` clearing the warning).
- [ ] **Accessibility & mobile:** Keyboard-navigable controls, visible focus states, `aria-current="page"` on active nav, `role="status"` / `aria-live="polite"` announcements, semantic table headers (`scope="col"`), and zero horizontal page overflow at `390x844`.

---

## 2. Ready-to-Paste English Prompt for Google AI Studio

Copy everything inside the block below and paste it into https://aistudio.google.com/ together with the reference images listed in Section 1A.

````text
Build an interactive React + TypeScript prototype for the **Project Health & WIP** overview screen of **PC Erwin** (an automated software delivery control plane). Use local synthetic sample data only (no backend calls).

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
  - `--mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` (use for Jira keys, project keys, workflow IDs, step names, PR numbers, KPI values, and counts)
  - `--text-xs: 0.6875rem`, `--text-sm: 0.75rem`, `--text-md: 0.875rem`, `--text-base: 16px`, `--text-lg: 1.25rem`
- **Spacing & radii tokens**
  - `--space-1: 0.375rem`, `--space-2: 0.75rem`, `--space-3: 1rem`, `--space-4: 1.25rem`
  - `--radius-sm: 0.25rem`, `--radius-md: 0.5rem`, `--radius-lg: 0.75rem`, `--radius-full: 999px`

### 2. Shared Component Rules
Preserve the shared component semantics from the approved baseline:
- **Shell & Navigation:** Top header with `PE` brand mark, `PC Erwin` / `Supervision dashboard`, and primary navigation links: `Human queue`, `Project health` (active, `aria-current="page"`), and `Agents & Subscriptions`.
- **Tables (`DataTable`):** Structured tables inside an overflow-safe wrapper so mobile viewports (`390x844`) never overflow horizontally. Support highlighted attention rows (for overdue decisions, stalled workflows, and active project filter).
- **Status labels & Badges (`StatusLabel`, `Badge`, `GateBadge`):**
  - Use all 8 canonical Task statuses: `Ready` (neutral), `In Progress` (accent), `Awaiting Human` (warning), `Waiting` (warning), `Blocked` (danger), `Failed` (danger), `Done` (success), `Cancelled` (neutral).
  - Gate badges: `PR approval` (PR indigo tone `--pr-*`), `Plan approval` (warning amber tone).
  - Attention & outcome badges: `Overdue` / `Needs attention` / `Delayed heartbeat` / `Failed` (danger), `Within SLA` / `Retried` / escalation counts > 0 (warning), `Merged` / `First pass` / `Healthy` / `On track` (success), `In progress` (accent), project keys (neutral mono).
- **Cards (`EvidenceCard`) & State views (`StateView`):** Consistent bordered panels with icon + heading + right-aligned meta badge, and dedicated `loading`, `empty`, and `error` state views.

### 3. Supervisor Goal & Layout Exploration Focus
The supervisor monitors multi-project work in progress, switches between projects, spots overdue human decisions and stalled workflows immediately, inspects first-pass CI, merge, and escalation rates, and jumps directly to the right Task detail screen.

Within the approved visual language above, **explore layout and interaction improvements** over the attached working UI:
1. **Above-the-fold triage hierarchy (`1440x1000`):** In the current working UI, two rows of KPI cards plus the 8-status breakdown push `Stalled workflows` below the fold on desktop. Explore a higher-signal layout (for example, a tighter KPI summary band, an inline or compact Task status breakdown bar, and/or placing `Waiting & overdue human decisions` and `Stalled workflows` higher up or in a balanced attention grid) so overdue decisions and stalled workflows are immediately visible without scrolling.
2. **Effortless project switching & cross-project context:** Make switching between `All projects`, `ALPHA`, and `BETA` fast and unmistakable (e.g. segmented project switcher or filter pills synchronized with the `Projects overview` comparison table), while clearly showing which project scope is active.
3. **Clear delivery rate context & direct Task drill-down:** Keep rate percentages paired with their exact denominators (`1 of 4 verified Runs`, `2 of 3 completed Runs`, `3 of 7 total Runs`), surface stall details (`No activity heartbeat received for 12m during isolated sandbox test execution.`) cleanly without cluttering tables, and make `Open Task` from any decision, stall, or delivery row unmistakable.
4. **Responsive mobile ergonomics (`390x844`):** Instead of stacking 6 tall full-width KPI cards above the first actionable alert on mobile, explore a compact 2-column KPI grid and clean mobile table/card presentation with zero horizontal page overflow.

### 4. Fixed Synthetic Sample Data (Fixed Clock: `2026-12-16T12:00:00.000Z`)
Use this exact synthetic dataset so both candidates can be compared side by side:

- **Thresholds & snapshot metadata:**
  - Fixed current clock: `2026-12-16 12:00:00 UTC` (`2026-12-16T12:00:00.000Z`)
  - Overdue decision threshold: `24h`
  - Stale snapshot threshold: `5m` (stale fixture timestamp: `2026-12-16 11:42:00 UTC`)
  - Active WIP statuses: `In Progress`, `Awaiting Human`, `Waiting`, `Blocked`
- **Projects (2):**
  1. `ALPHA` — repository: `acme/alpha-service` (lifecycle: `ready`, intake: enabled)
  2. `BETA` — repository: `acme/beta-platform` (lifecycle: `ready`, intake: enabled)
- **Waiting & overdue human decisions (2 total, 1 overdue):**
  1. `BETA-42` · Run `2` · project `BETA` · gate: `PR approval` (`pr-approval`) · title: `Reviewed implementation` · requested: `2026-12-15 09:30:00 UTC` · elapsed wait: `1d 2h` (`26h 30m`) · status: **Overdue** (`>= 24h`) · reason: `Reviewed PR #73 (Reviewed implementation) at 0123456 passed CI and independent review. Approve merge readiness or reject it with a reason.` · link: `/dashboard/tasks/BETA-42/2`
  2. `ALPHA-101` · Run `1` · project `ALPHA` · gate: `Plan approval` (`plan-approval`) · title: `Task plan a5a5a5a5a5a5` · requested: `2026-12-16 10:30:00 UTC` · elapsed wait: `1h 30m` · status: **Within SLA** · reason: `Risk-labelled Task plan a5a5a5a5a5a5 is ready. Approval is required before implementation.` · link: `/dashboard/tasks/ALPHA-101/1`
- **Stalled workflows (1 active):**
  1. `ALPHA-108` · Run `1` · project `ALPHA` · incident: `inc-alpha-108-1` · workflow: `lead/ALPHA-108/1` · step: `implement` (`runImplementation`) · stall reason: `Delayed heartbeat` (`delayed-heartbeat`) · heartbeat age: `12m` · elapsed: `42m` · alerts: `2` · first detected: `2026-12-16 11:48:00 UTC` · detail: `No activity heartbeat received for 12m during isolated sandbox test execution.` · link: `/dashboard/tasks/ALPHA-108/1`
- **Delivery outcomes & Runs (7 Tasks across 7 Runs):**
  1. `BETA-42` · Run `2` · `BETA` · status: `Awaiting Human` · step: `human-approval` · First-pass CI: `First pass` (`true`, 1 run / 0 failures) · outcome: `In progress` · escalations: `0` · PR: `#73` (`Reviewed implementation`) · updated: `2026-12-16 09:30:00 UTC` · link: `/dashboard/tasks/BETA-42/2`
  2. `ALPHA-108` · Run `1` · `ALPHA` · status: `In Progress` · step: `implement` · First-pass CI: `—` (`null`) · outcome: `In progress` · escalations: `0` · PR: `—` · updated: `2026-12-16 11:48:00 UTC` · link: `/dashboard/tasks/ALPHA-108/1`
  3. `ALPHA-101` · Run `1` · `ALPHA` · status: `Awaiting Human` · step: `plan` · First-pass CI: `—` (`null`) · outcome: `In progress` · escalations: `0` · PR: `—` · updated: `2026-12-16 10:30:00 UTC` · link: `/dashboard/tasks/ALPHA-101/1`
  4. `BETA-40` · Run `1` · `BETA` · status: `Blocked` · step: `verification` · First-pass CI: `Retried` (`false`, 3 runs / 3 failures) · outcome: `In progress` · escalations: `1` · PR: `#72` (`Retry policy adjustments`) · updated: `2026-12-16 08:15:00 UTC` · link: `/dashboard/tasks/BETA-40/1`
  5. `BETA-39` · Run `1` · `BETA` · status: `Done` · step: `close` · First-pass CI: `—` (`null`) · outcome: `Merged` · escalations: `0` · PR: `#71` (`Add webhook signature check`) · updated: `2026-12-15 18:20:00 UTC` · link: `/dashboard/tasks/BETA-39/1`
  6. `ALPHA-95` · Run `1` · `ALPHA` · status: `Done` · step: `close` · First-pass CI: `Retried` (`false`, 2 runs / 1 failure) · outcome: `Merged` · escalations: `1` · PR: `#68` (`Isolate queue projection queries`) · updated: `2026-12-15 15:05:00 UTC` · link: `/dashboard/tasks/ALPHA-95/1`
  7. `ALPHA-99` · Run `1` · `ALPHA` · status: `Failed` · step: `verification` · First-pass CI: `Retried` (`false`, 3 runs / 3 failures) · outcome: `Failed` · escalations: `1` · PR: `#70` (`Migration lock timeout repro`) · updated: `2026-12-15 12:40:00 UTC` · link: `/dashboard/tasks/ALPHA-99/1`
- **Computed scope totals (must match when switching projects):**
  - **All projects:** Active WIP `4` (`7 Tasks across 7 Runs`), Statuses: `Ready: 0`, `In Progress: 1`, `Awaiting Human: 2`, `Waiting: 0`, `Blocked: 1`, `Failed: 1`, `Done: 2`, `Cancelled: 0`; Waiting decisions `2` (`1 overdue (>= 24h)`); Stalled workflows `1` (`Needs attention`); First-pass CI `25%` (`1 of 4 verified Runs`); Merge rate `67%` (`2 of 3 completed Runs`); Escalation rate `43%` (`3 of 7 total Runs`).
  - **`ALPHA` (`acme/alpha-service`):** Active WIP `2` (`4 Tasks across 4 Runs`), Statuses: `In Progress: 1`, `Awaiting Human: 1`, `Failed: 1`, `Done: 1` (others `0`); Waiting decisions `1` (`0 overdue`, `ALPHA-101`); Stalled workflows `1` (`ALPHA-108`); First-pass CI `0%` (`0 of 2 verified Runs`); Merge rate `50%` (`1 of 2 completed Runs`); Escalation rate `50%` (`2 of 4 total Runs`).
  - **`BETA` (`acme/beta-platform`):** Active WIP `2` (`3 Tasks across 3 Runs`), Statuses: `Awaiting Human: 1`, `Blocked: 1`, `Done: 1` (others `0`); Waiting decisions `1` (`1 overdue`, `BETA-42`); Stalled workflows `0` (`Healthy` / `No active stalls`); First-pass CI `50%` (`1 of 2 verified Runs`); Merge rate `100%` (`1 of 1 completed Runs`); Escalation rate `33%` (`1 of 3 total Runs`).

### 5. Required Interactive Workflows & State Transitions
Implement all of the following interactions using local React state:

1. **Switch between projects:**
   - Provide a `Project` filter (`All projects`, `ALPHA`, `BETA`) in the header and synchronized `Filter ALPHA` / `Filter BETA` / `Show all` actions in the `Projects overview` table.
   - Switching projects immediately recalculates KPI cards, the 8-status breakdown, waiting decisions, stalled workflows (showing the empty table message `"All active workflows in this scope are reporting healthy heartbeats."` when `BETA` is selected), and delivery outcomes.
2. **Open the correct Task:**
   - Clicking `Open Task` on any waiting decision, stalled workflow, or delivery outcome row opens a local Task preview drawer/modal or detail view clearly displaying the target route (`/dashboard/tasks/<jiraKey>/<run>`), `jiraKey`, `Run`, `projectKey`, `Status`, `currentStep`, and relevant context (decision gate & reason for waiting decisions, stall detail & heartbeat age for `ALPHA-108`, PR number/title and CI/escalation counts for delivery outcomes), with a `Back to Project health` / `Close` action (Escape key supported).
3. **Refresh & stale snapshot recovery:**
   - Clicking `Refresh` in the header or inside the stale warning banner restores fresh snapshot state (`Snapshot updated 2026-12-16 12:00:00 UTC`) and clears the stale banner.
4. **Prototype State Switcher (for side-by-side comparison):**
   - Include a small, unobtrusive prototype-only state bar (clearly labelled `Prototype preview state` so it can be ignored during production adaptation) to toggle between:
     - `Populated` (default dataset above)
     - `Loading` (`StateView` spinner: `"Loading project health"` — `"Waiting for Fastify project health, waiting decisions, stalled Runs and delivery outcomes."`)
     - `Empty` (`StateView` empty: `"No project activity yet"` — `"No Tasks, waiting decisions, stalled Runs or delivery outcomes match the selected project."`)
     - `Error` (`StateView` error: `"Project health unavailable"` — `"The Fastify API could not be reached for project health data. Retry after the local stack is healthy."` with `Retry` button returning to `Populated`)
     - `Stale snapshot` (warning banner at top with `role="status"` and `aria-live="polite"`: `"Project health snapshot may be stale — This overview is older than the freshness threshold. Refresh to fetch current Task counts, waiting decisions and stalled Runs. Last snapshot: 2026-12-16 11:42:00 UTC."` plus `Refresh` button restoring `Populated`)

### 6. Viewports & Accessibility
- Verify clean layout at **1440x1000 (desktop)** and **390x844 (mobile)** with zero horizontal page overflow.
- Use semantic HTML (`<header>`, `<nav>`, `<main>`, `<section>`, `<table>` with `scope="col"`, `<label>` associations), keyboard-accessible controls and dialogs/drawers (Escape to close, visible focus rings), `aria-current="page"` on active navigation, and `role="status"` / `aria-live="polite"` for stale banners and state views.
````

---

## 3. Recording the Developer's Decision on Issue #49

After running the prompt in Google AI Studio and comparing matching screenshots (`1440x1000` and `390x844`), behavior, and accessibility side by side, record the decision in a comment on [#49](https://github.com/35HaRRy/Project-Commander-Erwin/issues/49):

```markdown
### Comparison Decision — Project Health & WIP (#49)

- **Winner:** [Working UI (#48) | AI Studio alternative]
- **Rationale:** <Key layout, clarity, interaction, or accessibility reasons>
- **Screenshots / Link:** <Attached matching desktop 1440x1000 & mobile 390x844 captures or AI Studio link>
- **Next step for #50:**
  - If **Working UI** wins: close #50 as skipped (no export or file import required).
  - If **AI Studio** wins: manually add the selected reference files outside the runtime build (e.g. `docs/dashboard/ai-studio-reference/project-health/`), record their path/commit here, and proceed to #50.
```
