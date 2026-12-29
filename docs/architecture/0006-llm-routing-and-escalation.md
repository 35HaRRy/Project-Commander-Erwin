# ADR-0006: LLM routing and escalation

- Status: Accepted
- Date: 2026-12-01 (fallback rule 2026-12-03)

## Context

Work needs to reach the right provider, model and effort. Observations from the notes: high effort fixes missed details but not a wrong approach; cost should be judged per task, not per token, because a cheap model that burns more tokens is not cheaper; prices and benchmarks must be verified with our own evals; switching models mid-session is avoided.

## Decision

- Three tiers (cheap, mid, top) with a primary and a different-provider fallback model each (see brief §6.1).
- Escalation: CI failure → same model, higher effort. Approach rejected by review → higher tier. Top tier fails → human.
- No model change mid-session; escalation opens a new session with a handoff summary.
- Reviewer uses a different provider from the implementer, at least mid tier. [ADR-0013](0013-review-consent-without-second-provider.md) defines the exception by consent.
- Fallback is the first suitable model in the project's provider allowlist; confidential projects never use free models, so cheap-tier work falls back to the mid tier.
- Stage 1: deterministic table. Stage 2: JEV with input `{work type, labels, risk, estimated file count, role scorecard}` and output `{tier, model, effort, rationale}`.
- The table is updated monthly from the per-role scorecard; new models enter only after an eval.

## Consequences

- Escalation matches the failure type instead of always paying for the highest effort.
- Provider independence for review is guaranteed.
- Models Sol, Astra and Tera and the free model's data terms still need verification.
