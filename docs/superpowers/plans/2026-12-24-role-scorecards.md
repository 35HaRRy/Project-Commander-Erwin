# Monthly Role Scorecards Implementation Plan

**Goal:** Generate one immutable role scorecard per month and send an evidence-backed routing change through the existing routing review.

**Architecture:** A pure domain module attributes Run reports to the role, Tier and model that started each role's work. A store persists one scorecard and at most one proposal per month. The maintenance worker owns the monthly Temporal schedule. Submission reuses `agent_assignment_versions`, so the existing pull request approval and Run pinning govern activation.

**Spec:** GitHub issue #47, ADR-0002, ADR-0006, `docs/PC Erwin.md` sections 3.1, 6.1 and 8.3, `docs/agent-assignments.md`, `docs/task-pr-reporting.md`.

## Global Constraints

- Migration is `db/036-role-scorecards.sql`. No new dependencies. Fixtures only.
- The scheduled job never activates an assignment and never changes a Stage 1 decision.
- A proposal contains only executable decision-table rows and passes the existing candidate validation.
- A closed month is immutable. Months that have not ended are rejected.

## Review Focus

- Repeated and concurrent generation for one month returns the original scorecard and proposal.
- A Run counts in one month only, simulated Runs never influence routing, and missing measurements never look cheap or clean.
- An escalated Run stays attributed to the assignment that started it.
- Submission rejects a proposal whose routing baseline changed.
- Missing comparison data reads as "not measured", never as 0% or 100%.

## Tasks

1. **Scorecard domain** (`src/role-scorecard.ts`, `test/role-scorecard.test.mjs`): `previousMonth`, `monthPeriod`, `buildRoleScorecard`, `recommendRoleChanges`, `summarizeStage1Agreement`, `normalizeDecisionOutcome`.
2. **Persistence and generation** (`db/036-role-scorecards.sql`, `src/role-scorecard-store.ts`, `src/role-scorecard-activities.ts`): one transaction per month, append-only tables, idempotent comparison evidence.
3. **Routing review** (`src/agent-assignment-store.ts`, `src/role-scorecard-api.ts`): shared candidate validation, proposal id reused as assignment version id.
4. **Schedule** (`src/maintenance-worker.ts`, `src/maintenance-workflows.ts`): `pc-erwin-role-scorecard-monthly`, `0 6 1 * *` UTC.
5. **Compose verification** (`test/role-scorecard-compose.test.mjs`): two scheduled executions, one proposal, explicit approval, future-Run activation, unchanged rule-based triage.
