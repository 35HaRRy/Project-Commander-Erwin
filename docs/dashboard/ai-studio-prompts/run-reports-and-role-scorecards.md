# AI Studio Prompt & Reference Checklist — Run Reports & Role Scorecards (#55)

- **Comparison issue:** [#55](https://github.com/35HaRRy/Project-Commander-Erwin/issues/55)
- **Working UI:** [#54](https://github.com/35HaRRy/Project-Commander-Erwin/issues/54) (PR [#105](https://github.com/35HaRRy/Project-Commander-Erwin/pull/105))
- **Visual baseline:** [#20](https://github.com/35HaRRy/Project-Commander-Erwin/issues/20) (PR [#98](https://github.com/35HaRRy/Project-Commander-Erwin/pull/98)) — **AI Studio Classic Dashboard (dark mode, sky palette)**
- **Conditional adaptation issue:** [#56](https://github.com/35HaRRy/Project-Commander-Erwin/issues/56) (only starts if AI Studio wins and the developer hands off reference files; close as skipped if the working UI wins)
- **AI Studio URL:** https://aistudio.google.com/

---

## 1. Reference Checklist

### A. Approved reference images to attach in AI Studio

Attach these committed baseline captures from `docs/dashboard/reference/` alongside the prompt so AI Studio stays within the approved visual language:

- [ ] `docs/dashboard/reference/queue-desktop.png` (`1440x1000`) — approved Classic Dashboard shell, topbar navigation, dark sky palette, and table typography
- [ ] `docs/dashboard/reference/task-detail-desktop.png` (`1440x1000`) — approved card layout, badges, evidence panels, and inline detail styling
- [ ] `docs/dashboard/reference/baseline-components-desktop.png` (`1440x1000`) — approved shared components (`Navigation`, `DataTable`, `StatusLabel`, `Badge`, `GateBadge`, `ApprovalDialog`, `OutcomeNotice`)
- [ ] `docs/dashboard/reference/run-reports-desktop.png` (`1440x1000`) — current working Run Reports & Role Scorecards screen (populated state)
- [ ] `docs/dashboard/reference/run-reports-mobile.png` (`390x844`) — current working Run Reports & Role Scorecards screen (mobile layout)
- [ ] `docs/dashboard/reference/run-reports-empty-desktop.png` (`1440x1000`) — empty reports and scorecards state (`No run reports or role scorecards yet`)
- [ ] `docs/dashboard/reference/run-reports-stale-desktop.png` (`1440x1000`) — stale snapshot warning banner (`Run reports snapshot may be stale`)

*(Mobile empty and stale reference captures are also committed at `docs/dashboard/reference/run-reports-empty-mobile.png` and `docs/dashboard/reference/run-reports-stale-mobile.png` for mobile side-by-side comparison.)*

### B. Verification checklist for side-by-side comparison

Compare the working UI (`/dashboard/reports?fixture=reports|empty|stale|loading|error`) and the AI Studio prototype at matching viewport sizes (`1440x1000` desktop and `390x844` mobile):

- [ ] **Visual consistency:** Uses the exact approved dark-mode sky theme tokens (colors, typography, spacing, radii) and shared `Shell` / `Navigation` header (`Human queue`, `Project health`, `Budgets & Quotas`, active `Reports & Scorecards`, `Agents & Subscriptions`).
- [ ] **Trace costly PR from scorecard to Run:** Start from the `2026-11` Monthly Role Scorecard, compare `implementer` (`claude-code / Opus (top)` at `$6.90` / merged PR, `67%` first-pass CI, `1.5 avg` review rounds vs. `claude-code / Sonnet (mid)` at `$2.80` / merged PR, `86%` first-pass CI, `0.6 avg` review rounds), click `BETA-42#2` (`PR #73`, `$9.80`), and inspect the selected Run without losing scorecard context. Also verify cross-project trace: when filtered to `ALPHA`, clicking `BETA-42#2` from the scorecard clears the `ALPHA` filter (or switches scope) and opens `BETA-42#2`.
- [ ] **Human waiting time, review rounds & PR evidence:** In the selected Run inspector for `BETA-42 · Run 2`, confirm exact metrics (`$9.80`, `545k` tokens `410k in / 135k out`, `3h 30m` human waiting time, `3` review rounds, `3 runs · 1 failures` CI, `6h 25m` run duration), PR `#73` evidence (`Harden payment retry serialization and dead-letter recovery`, branch `pc-erwin/beta-42/run-2`, `9 files (+342 / -88)`, merged `2026-11-18 14:20:00 UTC`), all 3 per-step usage rows (`3. plan`, `5. implement`, `7. independent-review`), and the `Open Task detail` link (`/dashboard/tasks/BETA-42/2`).
- [ ] **Follow proposed routing change:** Inspect the `pending-approval` routing change proposal (`implementer`: `claude-code / Opus → claude-code / Sonnet`, 59% lower cost per merged PR with higher first-pass CI), its rationale (`Cost per merged PR is at least 10% lower without a quality regression.`), the PR link (`PR #204: routing: switch default implementer from Opus to Sonnet (2026-11 scorecard)`), and `Open routing settings` (`/dashboard/settings/agents`, preserving `?project=<key>` when filtered).
- [ ] **Project filtering & exact totals:** Switch cleanly between `All`, `ALPHA`, and `BETA` and confirm header count & KPI totals (`All`: `3 runs · $15.85`, `935k tokens`, `2 merged`, `33% first-pass CI`, `6h 15m` human wait, `6` review rounds / `2.0 avg / run`; `ALPHA`: `2 runs · $6.05`, `390k tokens`, `1 merged`, `50% first-pass CI`, `2h 45m` human wait, `3` review rounds / `1.5 avg / run`; `BETA`: `1 runs · $9.80`, `545k tokens`, `1 merged`, `0% first-pass CI`, `3h 30m` human wait, `3` review rounds / `3.0 avg / run`), filtered Run reports table, auto-selected Run in the inspector, and recalculated `Usage by role` and `Usage by model` tables.
- [ ] **Alternate states:** Exercise `loading`, `empty` (`No run reports or role scorecards yet`), `error` (`Run reports unavailable` with `Retry`), and `stale` (`Run reports snapshot may be stale`, `2026-12-16 11:42:00 UTC` with `Refresh` clearing the warning).
- [ ] **Accessibility & mobile:** Keyboard-navigable controls, visible focus states, `aria-current="page"` on active nav, `aria-pressed` on project/month filter pills, `role="status"` on stale banners and preview notices, semantic table headers (`scope="col"`), `<dl>` metric definitions, and zero horizontal page overflow at `390x844`.

---

## 2. Ready-to-Paste English Prompt for Google AI Studio

Copy everything inside the block below and paste it into https://aistudio.google.com/ together with the reference images listed in Section 1A.

````text
Build an interactive React + TypeScript prototype for the **Run Reports & Role Scorecards** screen of **PC Erwin** (an automated software delivery control plane). Use local synthetic sample data only (no backend calls).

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
  - `--mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` (use for USD amounts, token counts, percentages, durations, Jira keys, Run keys, PR numbers, branch names, diff stats, provider/model names, and timestamps)
  - `--text-xs: 0.6875rem`, `--text-sm: 0.75rem`, `--text-md: 0.875rem`, `--text-base: 16px`, `--text-lg: 1.25rem`
- **Spacing & radii tokens**
  - `--space-1: 0.375rem`, `--space-2: 0.75rem`, `--space-3: 1rem`, `--space-4: 1.25rem`
  - `--radius-sm: 0.25rem`, `--radius-md: 0.5rem`, `--radius-lg: 0.75rem`, `--radius-full: 999px`

### 2. Shared Component Rules
Preserve the shared component semantics from the approved baseline:
- **Shell & Navigation:** Top header with `PE` brand mark, `PC Erwin` / `Supervision dashboard`, and primary navigation links: `Human queue`, `Project health`, `Budgets & Quotas`, `Reports & Scorecards` (active, `aria-current="page"`), and `Agents & Subscriptions`.
- **Tables (`DataTable`):** Structured tables inside an overflow-safe wrapper so mobile viewports (`390x844`) never overflow horizontally. Right-align numeric columns (`Runs / Merged`, `Cost / Merged PR`, `First-pass CI`, `Review rounds / Findings`, `Cost & Tokens`, `Human wait`, `Review / CI`, `Duration`, `Tokens`, `Cost`) and display `—` whenever step token counts are unmeasured (`tokensMeasured === false`).
- **Badges & Status Labels (`StatusLabel`, `Badge`):**
  - Run outcome mapping: `merged` → `Done` (success `--success-*`), `rejected` → `Rejected` (danger `--danger-*`), `failed` → `Failed` (danger), `cancelled` → `Cancelled` (neutral), `in-progress` → `In Progress` (accent `--accent-*`).
  - Risk labels: `high-risk` / `security` (warning `--warning-*`).
  - Proposal status: `pending-approval` / `draft` / `proposed` (warning), `approved` / `active` (success), `rejected` (danger).
  - Project & role tags: project keys in accent mono badge (`ALPHA`, `BETA`), role pills (`planner`, `implementer`, `reviewer`) in neutral badges.
- **Cards (`EvidenceCard`) & State views (`StateView`):** Consistent bordered panels with icon + heading + right-aligned meta badges, inline `role="status"` stale banner, and dedicated `loading`, `empty`, and `error` state views.

### 3. Supervisor Goal & Layout Exploration Focus
The supervisor inspects project-filtered Task statistics, PR evidence, token usage, cost, and monthly role performance; traces a costly PR (`BETA-42#2` / `PR #73`, `$9.80`) directly from the Monthly Role Scorecard to its Run; inspects human waiting time, review rounds, rework, and per-step model cost; and follows a proposed routing change (`implementer`: `claude-code / Opus → claude-code / Sonnet`, `PR #204`) to either its PR or the Agents & Subscriptions routing settings.

Within the approved visual language above, **explore layout and interaction improvements** over the attached working UI:
1. **Above-the-fold scorecard-to-Run traceability (`1440x1000`):** In the current working UI, the KPI row, Monthly Role Scorecard table, and Proposed Routing Change panel fill the entire first desktop viewport, pushing the `Run & PR evidence` inspector, `Task statistics & Run reports` table, and `Usage by role` / `Usage by model` breakdowns completely below the fold. Explore a tighter, higher-signal arrangement (for example, a split master-detail layout or sticky/docked Run Evidence drawer alongside the scorecard and Run list) so clicking a costly PR from the scorecard reveals its Run evidence, human waiting time, review rounds, and per-step cost immediately without vertical scrolling.
2. **Cleaner scorecard visual emphasis & side-by-side Opus vs. Sonnet comparison:** In the current working UI, highlighting every scorecard row that participated in the selected Run turns 3 of 4 rows blue at once, making it harder to spot the costly outlier (`implementer` `claude-code / Opus` at `$6.90` / merged PR vs. `Sonnet` at `$2.80` / merged PR — `59%` lower cost with `86%` vs `67%` first-pass CI), and repeats identical `Trace to Run` pills on `planner` and `reviewer`. Explore clearer visual comparison cues (such as highlighting the proposed swap pair or cost/CI delta directly in the scorecard) while preserving single-click tracing to any matched Run.
3. **Human waiting time vs. agent working time & rework breakdown clarity:** The dataset includes `leadTimeMs`, `agentWorkingTimeMs`, `humanWaitingTimeMs`, and `rework` (`ciCorrectionRounds`, `reviewCorrectionRounds`, `humanRejectionRounds`) plus `reviewerFindingsBySeverity`. In the current working UI, `agentWorkingTimeMs` and the rework breakdown are not surfaced in the Run inspector. Explore a compact visual time-split bar (`Agent working` vs. `Human waiting` vs. other lead time) and rework/findings summary inside the Run inspector so the supervisor immediately sees *why* `BETA-42#2` took `6h 25m` with `3h 30m` human wait and `3` review rounds.
4. **Responsive mobile ergonomics (`390x844`):** In the current working UI, four full-width stacked KPI cards consume the entire first mobile screen before the scorecard or routing proposal appears. Explore a compact 2x2 KPI grid on mobile, compact filter controls, and clean responsive cards/tables with zero horizontal page overflow.

### 4. Fixed Synthetic Sample Data (Fixed Clock: `2026-12-16T12:00:00.000Z`)
Use this exact synthetic dataset so both candidates can be compared side by side:

- **Snapshot metadata & filters:**
  - Fixed current clock: `2026-12-16 12:00:00 UTC` (`2026-12-16T12:00:00.000Z`)
  - Stale snapshot threshold: `5m` (stale fixture timestamp: `2026-12-16 11:42:00 UTC`)
  - Projects: `All`, `ALPHA`, `BETA`
  - Available scorecard months: `2026-11` (generated `2026-12-01 01:00:00 UTC` by `monthly-scorecard-job`; `13 runs`, `11 merged PRs`, `2` excluded simulated runs)
- **Summary KPIs by project filter (must recalculate accurately when switching projects):**
  - **`All` (`3 runs · $15.85`):** Total cost `$15.85` (`935k tokens` — `707k in / 228k out`) · PR outcomes `2 merged` (`3 runs · 33% first-pass CI`, `1 / 3`) · Human waiting time `6h 15m` (`Across decision gates`, avg `2h 5m`) · Review rounds `6` (`2.0 avg / run`) · Cost / merged PR `$7.93`
  - **`ALPHA` (`2 runs · $6.05`):** Total cost `$6.05` (`390k tokens` — `297k in / 93k out`) · PR outcomes `1 merged` (`2 runs · 50% first-pass CI`, `1 / 2`) · Human waiting time `2h 45m` (`Across decision gates`, avg `1h 22m`) · Review rounds `3` (`1.5 avg / run`) · Cost / merged PR `$6.05`
  - **`BETA` (`1 runs · $9.80`):** Total cost `$9.80` (`545k tokens` — `410k in / 135k out`) · PR outcomes `1 merged` (`1 runs · 0% first-pass CI`, `0 / 1`) · Human waiting time `3h 30m` (`Across decision gates`, avg `3h 30m`) · Review rounds `3` (`3.0 avg / run`) · Cost / merged PR `$9.80`
- **Monthly Role Scorecard (`2026-11` — 4 rows, monthly totals across all projects):**
  1. `implementer` · `claude-code / Opus (top)` · Runs/Merged `6 / 5` · Cost/Merged PR `$6.90` (`$34.50 total`) · First-pass CI `67%` (`4 / 6`) · Review rounds/Findings `1.5 avg` (`0C / 5M / 8m`, 4 notes, 17 total) · Escalations `3` (`0.5 avg`, `1` model escalation) · Matched runs: `BETA-42#2` (`PR #73`, `$9.80`)
  2. `implementer` · `claude-code / Sonnet (mid)` · Runs/Merged `7 / 6` · Cost/Merged PR `$2.80` (`$16.80 total`) · First-pass CI `86%` (`6 / 7`) · Review rounds/Findings `0.6 avg` (`0.57`, `0C / 2M / 6m`, 5 notes, 13 total) · Escalations `1` (`0.14 avg`, `0` model escalations) · Matched runs: `ALPHA-108#1` (`PR #114`, `$3.40`), `ALPHA-101#1` (`PR #119`, `$2.65`)
  3. `planner` · `claude-code / Sonnet (mid)` · Runs/Merged `13 / 11` · Cost/Merged PR `$0.95` (`$10.45 total`) · First-pass CI `77%` (`10 / 13`) · Review rounds/Findings `1.0 avg` (`0C / 7M / 14m`, 9 notes, 30 total) · Escalations `4` (`0.31 avg`) · Matched runs: `BETA-42#2` (`PR #73`, `$9.80`), `ALPHA-108#1` (`PR #114`, `$3.40`), `ALPHA-101#1` (`PR #119`, `$2.65`)
  4. `reviewer` · `codex / Codex 5.4 (mid)` · Runs/Merged `13 / 11` · Cost/Merged PR `$1.20` (`$13.20 total`) · First-pass CI `77%` (`10 / 13`) · Review rounds/Findings `1.0 avg` (`0C / 7M / 14m`, 9 notes, 30 total) · Escalations `4` (`0.31 avg`) · Matched runs: `BETA-42#2` (`PR #73`, `$9.80`), `ALPHA-108#1` (`PR #114`, `$3.40`), `ALPHA-101#1` (`PR #119`, `$2.65`)
  - *Stage 1 shadow agreement metadata:* `tier-routing` (`jev-shadow` v0.1): `11 / 12` agreed (`92%`, meets threshold).
- **Proposed Routing Change (`2026-11`):**
  - Status: `pending-approval` (`createdAt: 2026-12-01 01:05:00 UTC`)
  - Summary: `Route default implementer to claude-code/Sonnet after 2026-11 scorecard showed 59% lower cost per merged PR with higher first-pass CI.`
  - Change: `implementer` · `claude-code / Opus → claude-code / Sonnet` (account `claude-team`) · Reason: `Cost per merged PR is at least 10% lower without a quality regression.`
  - Other roles reviewed (`keep-current`): `planner` (`claude-code / Sonnet`), `reviewer` (`codex / Codex 5.4`).
  - Actions:
    - Primary PR link: `PR #204: routing: switch default implementer from Opus to Sonnet (2026-11 scorecard)` (`https://github.example.test/acme/pc-erwin/pull/204`)
    - Secondary link: `Open routing settings` (`/dashboard/settings/agents`, or `/dashboard/settings/agents?project=<ALPHA|BETA>` when filtered)
- **Run Reports (3 total, sorted by cost descending; default selected Run is `BETA-42#2` in `All` and `BETA`, or `ALPHA-108#1` in `ALPHA`):**
  1. **`BETA-42#2`** (`BETA-42 · Run 2`) · project `BETA` · outcome `merged` (`Done`) · risk badge `high-risk` · model `Opus (top)` · effort `high`
     - Cost `$9.80` · Tokens `545k` (`410k in / 135k out`) · Human waiting time `3h 30m` · Agent working time `1h 15m` · Run duration `6h 25m` · Lead time `6h 50m`
     - Review rounds `3` · CI `3 runs · 1 failures` (first-pass CI: no) · Rework: `3` total (`1` CI correction, `1` review correction, `1` human rejection) · Retries `2` · Human interventions `2` · Escalations `1` · Memory proposals `1` · Reviewer findings: `0C / 2M / 3m / 1 note` (`6` total)
     - PR evidence: `PR #73: Harden payment retry serialization and dead-letter recovery` (`https://github.example.test/acme/beta/pull/73`) · branch `pc-erwin/beta-42/run-2` · diff `9 files (+342 / -88)` · merged `2026-11-18 14:20:00 UTC`
     - Task detail link: `/dashboard/tasks/BETA-42/2`
     - Per-step usage:
       - `3. plan` · `planner` · `claude-code / Sonnet` · `9m` · `83k` (`65k in / 18k out`) · `$1.10`
       - `5. implement` · `implementer` · `claude-code / Opus` · `47m` · `344k` (`255k in / 89k out`) · `$6.90`
       - `7. independent-review` · `reviewer` · `codex / Codex 5.4` · `19m` · `118k` (`90k in / 28k out`) · `$1.80`
  2. **`ALPHA-108#1`** (`ALPHA-108 · Run 1`) · project `ALPHA` · outcome `merged` (`Done`) · risk: none · model `Sonnet (mid)` · effort `medium`
     - Cost `$3.40` · Tokens `217k` (`165k in / 52k out`) · Human waiting time `1h` · Agent working time `40m` · Run duration `2h 15m` · Lead time `2h 20m`
     - Review rounds `1` · CI `1 runs · 0 failures` (first-pass CI: yes) · Rework: `0` total · Retries `0` · Human interventions `1` · Escalations `0` · Memory proposals `1` · Reviewer findings: `0C / 0M / 1m / 2 notes` (`3` total)
     - PR evidence: `PR #114: Add webhook replay idempotency guard` (`https://github.example.test/acme/alpha/pull/114`) · branch `pc-erwin/alpha-108/run-1` · diff `4 files (+128 / -14)` · merged `2026-11-21 11:25:00 UTC`
     - Task detail link: `/dashboard/tasks/ALPHA-108/1`
     - Per-step usage:
       - `3. plan` · `planner` · `claude-code / Sonnet` · `6m` · `53k` (`42k in / 11k out`) · `$0.65`
       - `5. implement` · `implementer` · `claude-code / Sonnet` · `23m` · `112k` (`83k in / 29k out`) · `$1.95`
       - `7. independent-review` · `reviewer` · `codex / Codex 5.4` · `11m` · `52k` (`40k in / 12k out`) · `$0.80`
  3. **`ALPHA-101#1`** (`ALPHA-101 · Run 1`) · project `ALPHA` · outcome `rejected` (`Rejected`) · risk badge `security` · model `Sonnet (mid)` · effort `high` · failure category `human-rejection`
     - Cost `$2.65` · Tokens `173k` (`132k in / 41k out`) · Human waiting time `1h 45m` · Agent working time `35m` · Run duration `3h 10m` · Lead time `3h 20m`
     - Review rounds `2` · CI `2 runs · 1 failures` (first-pass CI: no) · Rework: `2` total (`1` CI correction, `0` review correction, `1` human rejection) · Retries `1` · Human interventions `2` · Escalations `1` · Memory proposals `0` · Reviewer findings: `0C / 1M / 2m / 0 notes` (`3` total)
     - PR evidence: `PR #119: Rotate webhook signing secret on schedule` (`https://github.example.test/acme/alpha/pull/119`) · branch `pc-erwin/alpha-101/run-1` · diff `5 files (+96 / -22)` · not merged (`mergedAt: null`)
     - Task detail link: `/dashboard/tasks/ALPHA-101/1`
     - Per-step usage:
       - `3. plan` · `planner` · `claude-code / Sonnet` · `7m` · `48k` (`38k in / 10k out`) · `$0.55`
       - `5. implement` · `implementer` · `claude-code / Sonnet` · `18m` · `85k` (`64k in / 21k out`) · `$1.45`
       - `7. independent-review` · `reviewer` · `codex / Codex 5.4` · `10m` · `40k` (`30k in / 10k out`) · `$0.65`
- **Usage & Cost Breakdowns (recalculate per project filter):**
  - **All:**
    - By role: `implementer` (`3` runs, `541k`, `$10.30`), `reviewer` (`3` runs, `210k`, `$3.25`), `planner` (`3` runs, `184k`, `$2.30`)
    - By model: `claude-code/Opus` (`1` run, `344k`, `$6.90`), `claude-code/Sonnet` (`3` runs, `381k`, `$5.70`), `codex/Codex 5.4` (`3` runs, `210k`, `$3.25`)
  - **`ALPHA`:**
    - By role: `implementer` (`2` runs, `197k`, `$3.40`), `reviewer` (`2` runs, `92k`, `$1.45`), `planner` (`2` runs, `101k`, `$1.20`)
    - By model: `claude-code/Sonnet` (`2` runs, `298k`, `$4.60`), `codex/Codex 5.4` (`2` runs, `92k`, `$1.45`)
  - **`BETA`:**
    - By role: `implementer` (`1` run, `344k`, `$6.90`), `reviewer` (`1` run, `118k`, `$1.80`), `planner` (`1` run, `83k`, `$1.10`)
    - By model: `claude-code/Opus` (`1` run, `344k`, `$6.90`), `codex/Codex 5.4` (`1` run, `118k`, `$1.80`), `claude-code/Sonnet` (`1` run, `83k`, `$1.10`)

### 5. Required Interactive Workflows & State Transitions
Implement all of the following interactions using local React state:

1. **Trace a costly PR from the scorecard to its Run:**
   - Clicking any matched Run button in the Monthly Role Scorecard (e.g., `BETA-42#2`, `ALPHA-108#1`, `ALPHA-101#1`) immediately selects that Run in the `Run & PR evidence` inspector (`#run-evidence-inspector`) and highlights the corresponding row in `Task statistics & Run reports`.
   - **Cross-project trace:** If the user is currently filtered to `ALPHA` and clicks `BETA-42#2` in the Monthly Role Scorecard, automatically reset the project filter to `All` (so `BETA-42#2` is in scope) and select `BETA-42#2` in the inspector, showing a brief `role="status"` notice if helpful.
   - Selecting any row in `Task statistics & Run reports` also updates the `Run & PR evidence` inspector.
2. **Inspect human waiting time, review rounds, PR evidence & per-step usage:**
   - The `Run & PR evidence` inspector displays total cost, token split (`input / output`), human waiting time, agent working time, review rounds, rework breakdown, CI runs/failures, run duration, PR evidence (`#number`, title, branch, files/lines diff, merged timestamp), and the per-step usage table.
   - Clicking `Open Task detail` (`/dashboard/tasks/<jiraKey>/<run>`) opens a local Task Detail preview drawer/modal showing the exact target route, Run summary, PR evidence, and a `Close` / `Back to Reports & Scorecards` action (Escape key supported).
3. **Follow the proposed routing change:**
   - Clicking `PR #204: routing: switch default implementer from Opus to Sonnet (2026-11 scorecard)` or `Open routing settings` (`/dashboard/settings/agents` or `/dashboard/settings/agents?project=<key>`) opens a local preview modal/drawer displaying the exact target URL/route, the `implementer` diff (`claude-code / Opus → claude-code / Sonnet`), the supporting scorecard evidence (`$6.90` vs `$2.80` per merged PR, `67%` vs `86%` first-pass CI), and a `Close` action (Escape key supported).
4. **Filter by project (and scorecard month):**
   - Provide `Project` filter controls (`All`, `ALPHA`, `BETA`) with `aria-pressed` that immediately recalculate the header badge, all 4 KPI cards, `Task statistics & Run reports`, `Usage by role`, and `Usage by model`. If the currently selected Run is outside the new project filter, automatically select the first Run in the filtered list (`ALPHA-108#1` for `ALPHA`, `BETA-42#2` for `BETA`).
   - Show the `Scorecard` month selector (`2026-11` active).
5. **Refresh & Prototype State Switcher (for side-by-side comparison):**
   - Include a small, unobtrusive prototype-only state bar (clearly labelled `Prototype preview state` so it can be ignored during production adaptation) to toggle between:
     - `Populated` (default dataset above)
     - `Loading` (`StateView` spinner: `"Loading run reports and role scorecards"` — `"Waiting for Fastify Task statistics, PR evidence, usage, and monthly role scorecards."`)
     - `Empty` (`StateView` empty: `"No run reports or role scorecards yet"` — `"Completed Runs and generated monthly role scorecards will appear here for the selected project."`, plus `"Show all projects"` button when a project filter is active)
     - `Error` (`StateView` error: `"Run reports unavailable"` — `"The Fastify reporting API could not be reached. Retry after the local stack is healthy."` with `Retry` button returning to `Populated`)
     - `Stale snapshot` (warning banner at top with `role="status"`: `"Run reports snapshot may be stale — The latest reporting snapshot is older than the freshness threshold. Refresh to load current Run statistics and role scorecards."` with snapshot timestamp `2026-12-16 11:42:00 UTC` and `Refresh` button restoring `Populated` and clearing the banner)

### 6. Viewports & Accessibility
- Verify clean layout at **1440x1000 (desktop)** and **390x844 (mobile)** with zero horizontal page overflow.
- Use semantic HTML (`<header>`, `<nav>`, `<main>`, `<section>`, `<table>` with `scope="col"`, `<dl>` for Run metrics), keyboard-accessible controls and modals/drawers (Escape to close, visible focus rings), `aria-current="page"` on active navigation, `aria-pressed` on filter buttons, descriptive `aria-label` on Run trace buttons (`Inspect run BETA-42#2`), and `role="status"` announcements for stale banners.
````

---

## 3. Recording the Developer's Decision on Issue #55

After running the prompt in Google AI Studio and comparing matching screenshots (`1440x1000` and `390x844`), behavior, and accessibility side by side, record the decision in a comment on [#55](https://github.com/35HaRRy/Project-Commander-Erwin/issues/55):

```markdown
### Comparison Decision — Run Reports & Role Scorecards (#55)

- **Winner:** [Working UI (#54) | AI Studio alternative]
- **Rationale:** <Key layout, clarity, interaction, or accessibility reasons>
- **Screenshots / Link:** <Attached matching desktop 1440x1000 & mobile 390x844 captures or AI Studio link>
- **Next step for #56:**
  - If **Working UI** wins: close #56 as skipped (no export or file import required).
  - If **AI Studio** wins: manually add the selected reference files outside the runtime build (e.g. `docs/dashboard/ai-studio-reference/run-reports/`), record their path/commit here, and proceed to #56.
```
