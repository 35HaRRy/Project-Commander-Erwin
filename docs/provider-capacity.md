# Provider Capacity and Weekly Spending Pace

PC Erwin checks provider capacity independently after step budget approval (ADR-0009, ADR-0006, brief §6.2, §9 S10).

## Pre-Step Double Check

- `POST /provider-capacity/check` requires an active approved budget reservation (`budgetReservationId` in `step_budget_reservations` with `status = 'reserved'`). Requests without an approved reservation are rejected with HTTP `409` (`budget-not-approved`).

## Quota Readings, Token Estimates, Five-Hour Windows, and 20% Interactive Reserve

- **Quota sources**: providers configured with `provider-reading` accept live quota snapshots via `POST /provider-capacity/providers/:provider/quota-reading`. Providers without quota visibility use `token-estimate`, tracking tokens in five-hour and weekly windows.
- **Limit errors**: `POST /provider-capacity/providers/:provider/limit-error` marks the provider full until its reset timestamp (`five_hour_full_until` or `weekly_full_until`) and records an operator notification (`provider-limit-error`).
- **Five-hour windows**: once `now >= fiveHourResetAt`, the five-hour usage counter resets automatically and expired full-until locks clear.
- **Weekly 20% interactive reserve**: `20%` of each provider's weekly limit is reserved for the operator's interactive sessions (`agentWeeklyLimitTokens = weeklyLimitTokens - ceil(weeklyLimitTokens * 20%)`). Agents never use this reserve, even when `continue-past-pace` is active.

## Operator Notifications and Billing-Preserving Fallback

- Reaching a five-hour limit, provider limit error, interactive reserve, or weekly pace threshold persists an audit record in `provider_capacity_notifications`.
- When capacity on the primary provider is unavailable or `move-to-fallback` is active, PC Erwin evaluates fallback candidates against:
  1. **Billing choice preservation**: a `subscription` request never falls back to a `paid-api` candidate (`billing-choice-mismatch`).
  2. **Project provider allowlist** (`permittedProviders`).
  3. **Confidentiality**: confidential projects never use free models (`confidential-free-model-disallowed`).
  4. **Reviewer independence**: reviewers never fall back to the implementer's provider (`reviewer-independence-violated`).
  5. **Fallback capacity availability**: the candidate provider must itself be configured with matching billing and available capacity.
- If no permitted fallback is available, PC Erwin returns `status: 'wait'` with `retryAfter` set to the reset timestamp and records a `waiting-for-reset` notification.

## Weekly Pace Decisions, Ongoing Work, and Scheduled Pace Reset

- Allowed weekly usage is `floor(agentWeeklyLimitTokens * min(1, elapsedWeekShare + paceBufferPercent / 100))`.
- Exceeding pace pauses new work starts (`status: 'paused-for-pace-decision'`, `paceStatus: 'awaiting-decision'`) until the operator records one of four decisions via `POST /provider-capacity/providers/:provider/pace-decision`:
  - `move-to-fallback`: routes new steps to the first permitted fallback with intact billing choice.
  - `postpone-low-priority`: postpones `low` priority steps (`postponed-low-priority`) while allowing `normal`/`high`/`critical` work within limits.
  - `continue-past-pace`: bypasses the weekly pace check while still enforcing the five-hour window and 20% interactive reserve.
  - `stop-all-new-work`: blocks all new starts (`stopped-by-pace-decision`) until the weekly pace resets.
- **Ongoing work**: steps already in `running` state are never cut off and always complete cleanly via `POST /provider-capacity/steps/:stepCheckId/complete`, even while new starts are paused, stopped, or after a weekly pace reset.
- **Scheduled pace reset**: `POST /provider-capacity/pace-resets` is idempotent per `(provider, nextWeekStartedAt)`, clears weekly usage and active pace decisions, preserves running steps, and persists across API restarts.
