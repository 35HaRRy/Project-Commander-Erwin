# AI Studio Dashboard Adaptation Plan

**Goal:** Give the human queue and Task detail the selected AI Studio design while keeping the production API, permissions and decision flow.

**Architecture:** Restyle the React views with theme tokens in `dashboard/src/styles.css` and shared components in `dashboard/src/components.tsx`. Keep `dashboard/src/api.ts` as the only data source. Port the reference's utility classes and icons to plain CSS and inline SVG.

**Spec:** GitHub issue #19, `docs/dashboard-design-workflow.md`, `docs/dashboard/ai-studio-reference/App.tsx`.

## Global constraints

- No new dependency, database migration or API route.
- Reference files stay outside the runtime build.
- Preserve decision semantics: the first valid reply wins, and duplicate or stale replies show the recorded answer.

## Review focus

- A gate answered in Slack must lock the controls, and the supervisor must be able to load the current state.
- A renewed gate must reset the controls and accept a new decision.
- An unauthorized actor must see why the decision was refused and be able to correct it.
- Queue and Task detail must not overflow at 390px.
- A failed read must offer a retry.

## Tasks

- [x] **Browser behavior.** Write `test/dashboard-behavior.test.mjs` against the production bundle with a stub API; watch it fail; adapt `App.tsx`, `components.tsx`, `api.ts` and `styles.css`.
- [x] **Real stack.** Update the selectors in `test/dashboard-compose.test.mjs` and run them against Compose.
- [x] **Visuals.** Compare old, AI Studio and adapted views at 1440x1000 and 390x844, review the differences, then refresh `docs/dashboard/reference`.
