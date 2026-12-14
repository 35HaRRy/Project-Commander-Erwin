# ADR-0009: Budget vs provider quota

- Status: Accepted
- Date: 2026-12-01 (provider quota rules added after)

## Context

The notes asked for a story-level token/dollar ceiling and a buffer check before continuing. Subscription providers also impose a 5-hour window and a weekly limit. On a subscription the marginal dollar cost is near zero, which makes a dollar budget meaningless unless the unit is defined. The same subscription is shared with the user's interactive sessions (the Claude limits are account-wide, including chat).

## Decision

- Two independent axes: **budget** ("is this worth spending on?", the human decides when full) and **provider quota** ("is there capacity now?", wait or fall back; the human is informed).
- Hierarchical budget: monthly global → project → task → step, with per-level reactions (brief §6.2). The task level is the hard stop.
- Unit: API-equivalent cost (tokens × API list price).
- Reservation before each step; 10–15% buffer; warn at 80%, stop at 100%. A running step is never cut off, because that wastes the tokens already spent.
- Pre-step double check: budget, then quota.
- Weekly pace: spending may not run ahead of the elapsed share of the week; when it does, the user chooses among four options and no new work starts until then.
- 20% of the weekly quota is reserved for the user's interactive use.
- If quota cannot be read, estimate with our own counter and treat a limit error as "full until reset".

## Consequences

- Cost per task stays comparable across subscription and API usage.
- Agents cannot burn the week's quota early or lock the user out of their own sessions.
