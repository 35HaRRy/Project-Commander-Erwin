# ADR-0002: Rules first, JEV later for decision points

- Status: Accepted
- Date: 2026-11-30 (transition rule 2026-12-03)

## Context

Several steps need a decision: triage, whether to grill, execution mode, tier. JEV is intended to simplify these decisions, but without data there is no way to tell whether its decisions are good.

## Decision

- **Stage 1:** decisions come from rule tables and the human. Every decision is logged.
- **Stage 2:** JEV makes the decision.
- The move happens per decision point: once JEV agrees with the logged Stage 1 decisions at least 90% of the time in a retrospective test, that decision point moves to JEV.
- "Stage" is used for this concept; "phase" refers to roadmap phases.

## Consequences

- Stage 1 produces the evaluation set Stage 2 needs at no extra cost.
- Decision points can move at different times.
- The 90% threshold is an assumption to be tuned.
