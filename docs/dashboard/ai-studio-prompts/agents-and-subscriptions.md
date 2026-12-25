# AI Studio Prompt & Reference Checklist — Agents and Subscriptions (#28)

- **Comparison issue:** [#28](https://github.com/35HaRRy/Project-Commander-Erwin/issues/28)
- **Working UI:** [#27](https://github.com/35HaRRy/Project-Commander-Erwin/issues/27) (PR [#99](https://github.com/35HaRRy/Project-Commander-Erwin/pull/99))
- **Visual baseline:** [#20](https://github.com/35HaRRy/Project-Commander-Erwin/issues/20) (PR [#98](https://github.com/35HaRRy/Project-Commander-Erwin/pull/98)) — **AI Studio Classic Dashboard (dark mode, sky palette)**
- **Conditional adaptation issue:** [#29](https://github.com/35HaRRy/Project-Commander-Erwin/issues/29) (only starts if AI Studio wins and the developer hands off reference files; close as skipped if the working UI wins)
- **AI Studio URL:** https://aistudio.google.com/

---

## 1. Reference Checklist

### A. Approved reference images to attach in AI Studio

Attach these committed baseline captures from `docs/dashboard/reference/` alongside the prompt so AI Studio stays within the approved visual language:

- [ ] `docs/dashboard/reference/queue-desktop.png` (`1440x1000`) — approved Classic Dashboard shell, topbar navigation, dark sky palette, and table typography
- [ ] `docs/dashboard/reference/task-detail-desktop.png` (`1440x1000`) — approved card layout, badges, evidence panels, and inline form styling
- [ ] `docs/dashboard/reference/baseline-components-desktop.png` (`1440x1000`) — approved shared components (`Navigation`, `DataTable`, `StatusLabel`, `Badge`, `ApprovalDialog`, `OutcomeNotice`)
- [ ] `docs/dashboard/reference/agents-settings-desktop.png` (`1440x1000`) — current working Agents & Subscriptions screen (populated state)
- [ ] `docs/dashboard/reference/agents-settings-mobile.png` (`390x844`) — current working Agents & Subscriptions screen (mobile layout)
- [ ] `docs/dashboard/reference/agents-settings-empty-desktop.png` (`1440x1000`) — empty / setup-required state
- [ ] `docs/dashboard/reference/agents-settings-stale-desktop.png` (`1440x1000`) — stale-settings conflict state with locked controls

### B. Verification checklist for side-by-side comparison

Compare the working UI (`/dashboard/settings/agents?fixture=settings|empty|stale`) and the AI Studio prototype at matching viewport sizes (`1440x1000` desktop and `390x844` mobile):

- [ ] **Visual consistency:** Uses the exact approved dark-mode sky theme tokens (colors, typography, spacing, radii) and shared `Shell` / `Navigation` header (`Human queue` + active `Agents & Subscriptions`).
- [ ] **Timing clarity:** Clearly shows when changes take effect — disconnecting removes access immediately (active Runs keep pinned reference and fail closed), while routing changes take effect only for newly started Runs after a human-approved PR is activated.
- [ ] **Subscription lifecycle:** Connect a new subscription (enforcing personal subscription automation terms confirmation + reference OR explicit paid API opt-in, plus isolated absolute `configHome`), test an available account, and disconnect an account immediately.
- [ ] **Override preview & validation:** Switch between `Project override` (`PILOT`) and `Global defaults`, preview a project override, and verify that assigning a same-provider Reviewer (e.g. `claude-code` / `anthropic` Reviewer when Implementer uses `anthropic`, directly or via fallback Implementer provider check) is rejected with `reviewer-provider-not-independent` and blocks routing PR submission.
- [ ] **Restore inheritance:** Restore a single overridden role (`Implementer`) or all roles back to inherited defaults and see the effective source revert from `project` to `default`.
- [ ] **Routing PR flow:** Submit a valid GitHub PR URL (`https://github.com/<owner>/<repo>/pull/<number>`), inspect the pending-approval confirmation (version ID, approval marker, artifact JSON), and follow the clickable routing PR link (`PR #104`, `PR #91`, and newly created PRs).
- [ ] **Alternate states:** Exercise `loading`, `empty` (0 connected accounts + setup-required banner), `error` (with Retry), and `stale` (conflict banner locking all mutation controls until "Load current state" is clicked).
- [ ] **Accessibility & mobile:** Keyboard-navigable controls, visible focus states, `aria-current="page"` on active nav, `role="alert"` / `role="status"` announcements, and zero horizontal page overflow at `390x844`.

---

## 2. Ready-to-Paste English Prompt for Google AI Studio

Copy everything inside the block below and paste it into https://aistudio.google.com/ together with the reference images listed in Section 1A.

````text
Build an interactive React + TypeScript prototype for the **Agents & Subscriptions** settings screen of **PC Erwin** (an automated software delivery control plane). Use local synthetic sample data only (no backend calls).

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
  - `--mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` (use for account aliases, model names, provider keys, version IDs, PR numbers)
  - `--text-xs: 0.6875rem`, `--text-sm: 0.75rem`, `--text-md: 0.875rem`, `--text-base: 16px`, `--text-lg: 1.25rem`
- **Spacing & radii tokens**
  - `--space-1: 0.375rem`, `--space-2: 0.75rem`, `--space-3: 1rem`, `--space-4: 1.25rem`
  - `--radius-sm: 0.25rem`, `--radius-md: 0.5rem`, `--radius-lg: 0.75rem`, `--radius-full: 999px`

### 2. Shared Component Rules
Preserve the shared component semantics from the approved baseline:
- **Shell & Navigation:** Top header with `PE` brand mark, `PC Erwin` / `Supervision dashboard`, and primary navigation links: `Human queue` and `Agents & Subscriptions` (active, `aria-current="page"`).
- **Tables (`DataTable`):** Structured tables inside an overflow-safe wrapper so mobile viewports (`390x844`) never overflow horizontally.
- **Status labels & Badges (`StatusLabel`, `Badge`):**
  - Success tone: `available`, `valid`, `active`
  - Warning tone: `pending-approval`, stale/setup notices
  - Danger tone: `unavailable`, `invalid`, `rejected`
  - Accent tone: provider badges (`claude-code`, `codex`) and `global` source
  - Neutral tone: `disconnected`, `default` source, billing badges (`subscription`, `paid-api`)
  - Success tone for `project` override source
- **Cards (`EvidenceCard`) & State views (`StateView`):** Consistent bordered panels with icon + heading + right-aligned meta badge, and dedicated `loading`, `empty`, and `error` state views.

### 3. Operator Goal & Layout Exploration Focus
The operator manages provider subscription connections, configures global or project-level role assignments (`Planner`, `Implementer`, `Reviewer`), previews validation before opening a routing PR, and tracks routing PR history.

Within the approved visual language above, **explore layout and interaction improvements** over the attached working UI:
1. **Above-the-fold scannability & progressive disclosure:** Instead of stacking a tall always-open "Connect subscription" form underneath the accounts table, explore a cleaner layout (for example, a primary `+ Connect subscription` button opening a slide-over drawer or accessible modal dialog, or a compact split/tabbed layout) so Subscription accounts, Effective role assignments, and Routing PR history are easier to scan together.
2. **Override diff & independence clarity:** Make it immediately obvious which roles are inherited (`default` / `global`) vs overridden (`project`), let the operator edit overrides cleanly with live preview and instant `reviewer-provider-not-independent` feedback, and make per-role `Restore inheritance` and `Restore all inherited` effortless.
3. **Contextual timing cues ("When changes take effect"):** Keep the two timing rules unmistakable without wasting vertical space — show them both clearly at a glance and contextually right beside Disconnect and Submit Routing PR actions:
   - *Disconnecting a subscription:* "Disconnecting an account removes PC Erwin access immediately. Active Runs keep their pinned reference and fail closed instead of falling back."
   - *Role assignment routing changes:* "Role assignment changes take effect only after a human-approved routing PR is activated, and apply exclusively to newly started Runs. Active Runs keep the assignments pinned when they started."
4. **Responsive mobile ergonomics (`390x844`):** Ensure dense tables and role editors stack or scroll cleanly with zero horizontal page overflow and comfortable touch targets.

### 4. Fixed Synthetic Sample Data (Fixed Clock: `2026-12-16T12:00:00.000Z`)
Use this exact synthetic dataset so both candidates can be compared side by side:

- **Operator actor:** `supervisor@example.test` (editable input recorded in audit log for connect, sign-in, disconnect, and routing PR changes)
- **Active project key:** `PILOT` (editable uppercase Jira key, e.g. `PILOT`, with `Load project` action)
- **Subscription accounts (3 total, 2 available):**
  1. `claude-primary@example.test` — provider: `claude-code`, billing: `subscription` (automation terms confirmed `2026-12-15 09:00:00 UTC`, ref: `Reviewed Anthropic automation terms`), state: `available`, Auth: `verified`, ACP: `v1` · `3 models` (`Opus`, `Sonnet`, `Haiku`), quota detail: `ACP v1 does not expose remaining 5-hour or weekly quota.`, validated: `2026-12-16 10:00:00 UTC`, `1 pinned Run` (`BETA-42` Run #2 as `implementer`).
  2. `codex-reviewer@example.test` — provider: `codex`, billing: `subscription` (automation terms confirmed `2026-12-15 09:15:00 UTC`, ref: `Reviewed OpenAI Codex automation terms`), state: `available`, Auth: `verified`, ACP: `v1` · `1 model` (`gpt-5.1-codex`), quota detail: `ACP v1 does not expose remaining 5-hour or weekly quota.`, validated: `2026-12-16 10:05:00 UTC`, `1 pinned Run` (`BETA-42` Run #2 as `reviewer`).
  3. `claude-legacy@example.test` — provider: `claude-code`, billing: `paid-api` (explicit opt-in `2026-12-10 14:00:00 UTC`), state: `disconnected` (disconnected `2026-12-14 16:30:00 UTC` by `supervisor@example.test`, reason: `Rotated to personal subscription account`), Auth: `verified`, ACP: `v1` · `0 models`, quota detail: `Disconnected account.`, validated: `2026-12-12 10:00:00 UTC`, `1 pinned Run` (`ALPHA-99` Run #1 as `planner`).
- **Model catalog:**
  - `Haiku` (`anthropic`, `cheap`, evaluated, agent `claude-code`)
  - `Sonnet` (`anthropic`, `mid`, evaluated, agent `claude-code`)
  - `Opus` (`anthropic`, `top`, evaluated, agent `claude-code`)
  - `gpt-5.1-codex` (`openai`, `top`, evaluated, agent `codex`)
  - `DeepSeek V4.1 Flash Free` (`opencode`, `cheap`, free: `true`, evaluated: `false`, unevaluated candidate)
- **Effective role assignments for `PILOT` (initial valid state):**
  - `Planner`: `claude-code` / `Opus` / `anthropic` / `claude-primary@example.test` / source: `default`
  - `Implementer`: `claude-code` / `Opus` / `anthropic` / `claude-primary@example.test` / source: `project` (version `bbbbbbbb`) — highlighted as overridden
  - `Reviewer`: `codex` / `gpt-5.1-codex` / `openai` / `codex-reviewer@example.test` / source: `default`
  - *(Inherited default for `Implementer` when inheritance is restored: `claude-code` / `Sonnet` / `anthropic` / `claude-primary@example.test` / source: `default`)*
- **Project policy for `PILOT`:**
  - `Confidential project (blocks free models)`: unchecked by default
  - `Permitted providers`: `anthropic` (checked), `openai` (checked) — must keep at least one checked
  - `Fallback Implementer provider check (optional independence validation)`: `Use effective Implementer provider` (default), `anthropic`, or `openai`
- **Routing PR history (2 changes):**
  1. `project: PILOT` · status: `pending-approval` · `Implementer: claude-code/Opus` · PR `#104` (`https://github.com/35HaRRy/Project-Commander-Erwin/pull/104`, title: `Use Opus Implementer override for PILOT`) · Takes effect: `Takes effect for new Runs after human PR approval and activation`
  2. `project: PILOT` · status: `active` · `Implementer: claude-code/Opus` · PR `#91` (`https://github.com/35HaRRy/Project-Commander-Erwin/pull/91`, title: `Initial PILOT project override`) · Takes effect: `Active for new Runs since 2026-12-15 14:35:00 UTC` (approved by `lead-reviewer`)

### 5. Required Interactive Workflows & State Transitions
Implement all of the following interactions using local React state:

1. **Connect a subscription:**
   - Fields: Provider (`claude-code` | `codex`), Account alias, Isolated `configHome` (must start with `/`), Adapter command (optional, placeholder `claude-agent-acp` / `codex-acp`), Workspace (optional, default `/tmp`), Billing choice (`Personal subscription` | `Paid API (explicit opt-in)`).
   - If `Personal subscription`: require checkbox `Confirm provider subscription automation terms` AND non-empty `Automation terms reference`.
   - If `Paid API (explicit opt-in)`: require checkbox `Explicitly opt in to paid API billing (credentials come only from allowlisted process environment)`.
   - On valid submit: add the new `available` account to the table, show a confirmation notice, and make it selectable in role assignment account dropdowns.
2. **Test and disconnect a subscription:**
   - `Test` on an available account updates its validated timestamp to `2026-12-16 12:00:00 UTC` and shows a confirmation notice.
   - `Disconnect` on an available account immediately marks it `disconnected`, disables its `Test`/`Disconnect` buttons, shows an immediate-effect notice (`Disconnected <alias>. Access was removed immediately.`), and notes that pinned Runs fail closed.
3. **Preview a project override & validate Reviewer independence:**
   - Allow switching scope between `Project override` (`PILOT`) and `Global defaults`.
   - For each role (`Planner`, `Implementer`, `Reviewer`), allow toggling `Override` (in project scope) and selecting `Agent`, `Model`, and `Account alias`.
   - Clicking `Preview override` (or live previewing) updates the Effective Role Assignments table and runs validation:
     - **Same-provider Reviewer rejection:** If Reviewer's provider matches the effective Implementer provider (or the selected `Fallback Implementer provider check`), show an alert banner with code `reviewer-provider-not-independent` explaining that Reviewer must use an independent provider from Implementer (two accounts at the same provider cannot satisfy independence), mark validation `invalid`, and **disable** routing PR submission.
     - Also reject unevaluated models (`model-not-evaluated`), free models when `Confidential project` is checked (`confidential-free-model-blocked`), disallowed providers (`provider-not-permitted`), or missing connected accounts (`account-missing`).
4. **Restore inheritance:**
   - Provide a per-role `Restore inheritance` action on overridden roles (e.g. `Implementer`) and a `Restore all inherited` button when any project override is active.
   - Restoring `Implementer` reverts it to `default` (`claude-code` / `Sonnet` / `claude-primary@example.test`) and re-validates.
5. **Submit and follow a routing PR:**
   - Inputs: GitHub pull request URL (must match `https://github.com/<owner>/<repo>/pull/<number>`), optional PR title, optional change summary.
   - Disabled whenever validation is `invalid`, stale state is active, or no permitted provider is selected.
   - On submit: record a new `pending-approval` change at the top of the Routing PR history table, display a confirmation box with short version ID, approval marker, commit artifact path + JSON preview, effective-timing reminder, and a clickable external link `Follow routing PR #<number>`.
6. **Prototype State Switcher (for side-by-side comparison):**
   - Include a small, unobtrusive prototype-only state bar (clearly labelled `Prototype preview state` so it can be ignored during production adaptation) to toggle between:
     - `Populated` (default dataset above)
     - `Loading` (`StateView` spinner: "Loading agents and subscriptions")
     - `Empty / Setup required` (0 connected accounts, warning banner: "Subscription setup required before starting Runs — Missing executable default accounts for: Planner (claude-code/Opus), Implementer (claude-code/Sonnet), Reviewer (codex/gpt-5.1-codex)", empty accounts table, invalid effective assignments with `account-missing`)
     - `Error` (`StateView` error: "Agents and subscriptions unavailable" with `Retry` button returning to `Populated`)
     - `Stale settings` (warning banner at top: "Settings changed in another session — Account claude-primary@example.test was disconnected by supervisor@example.test at 2026-12-16 11:45:00 UTC." locking all mutation controls until clicking `Load current state`, which clears the banner and unlocks controls)

### 6. Viewports & Accessibility
- Verify clean layout at **1440x1000 (desktop)** and **390x844 (mobile)** with zero horizontal page overflow.
- Use semantic HTML (`<header>`, `<nav>`, `<main>`, `<section>`, `<table>` with `scope="col"`, `<label>` associations), keyboard-accessible dialogs/drawers (Escape to close, focus management), `role="alert"` for errors, and `role="status"` for live confirmations.
````

---

## 3. Recording the Developer's Decision on Issue #28

After running the prompt in Google AI Studio and comparing matching screenshots (`1440x1000` and `390x844`), behavior, and accessibility side by side, record the decision in a comment on [#28](https://github.com/35HaRRy/Project-Commander-Erwin/issues/28):

```markdown
### Comparison Decision — Agents & Subscriptions (#28)

- **Winner:** [Working UI (#27) | AI Studio alternative]
- **Rationale:** <Key layout, clarity, interaction, or accessibility reasons>
- **Screenshots / Link:** <Attached matching desktop 1440x1000 & mobile 390x844 captures or AI Studio link>
- **Next step for #29:**
  - If **Working UI** wins: close #29 as skipped (no export or file import required).
  - If **AI Studio** wins: manually add the selected reference files outside the runtime build (e.g. `docs/dashboard/ai-studio-reference/agents-subscriptions/`), record their path/commit here, and proceed to #29.
```
