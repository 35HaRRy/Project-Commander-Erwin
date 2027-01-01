# Provider Routing for Retries, Outages, and Escalations

PC Erwin resolves Tier (`cheap`, `mid`, `top`), model, provider, and effort (`low`, `medium`, `high`) for every step, including retries, provider outages, and lost connections (ADR-0006, ADR-0007, brief §6.1, §8.1, §8.2).

## Optional Model and Adapter Verification Gates

- Migration `db/030-provider-routing.sql` seeds the verified Stage 1 defaults (`anthropic:Haiku`, `anthropic:Sonnet`, `anthropic:Opus`, `openai:gpt-5.1-codex`) as enabled, and optional routes (`opencode:DeepSeek V4.1 Flash Free`, `tera:Tera`, `sol:Sol`, `astra:Astra`) as disabled.
- New models registered via `POST /provider-routing/models` always start disabled (`enabled: false`).
- Before enabling any optional or new model (`POST /provider-routing/models/:modelKey/enable`), PC Erwin requires all five gates to pass:
  1. **Supported adapter verified** (`claude-code`, `codex`, or `opencode` with verification timestamp).
  2. **Current terms verified** (`termsVerified`, `termsReference`, timestamp).
  3. **Current prices verified** (`pricingVerified`, non-negative input/output micro-USD per million tokens, timestamp).
  4. **Data-use policy verified** (`dataUsePolicyVerified`, `dataRetentionPolicy`, `trainsOnCustomerData`, timestamp).
  5. **Evaluation passed** (`POST /provider-routing/models/:modelKey/evaluation` with `passed: true` and `evaluationReference`).
- Attempting to enable a model missing any gate returns HTTP `422` (`model-enablement-blocked`) with the exact `missingRequirements`. Unenabled or unverified models are never routed.

## Permitted Fallbacks, Confidential Promotion, and Actual Provider Independence

- `POST /provider-routing/resolve` evaluates candidates from the effective starting tier (`max(requestedTier, minimumRoleTier)`) up to `top`:
  - **Project allowlist**: providers outside `project.permittedProviders` are skipped (`provider-not-permitted`).
  - **Confidentiality**: confidential projects never use free models (`confidential-free-model-disallowed`) or models that train on customer data (`confidential-data-use-disallowed`); when no eligible non-free model exists in `cheap` tier, work is promoted to `mid` (or `top`) tier (`selection: 'tier-promotion'`).
  - **Billing choice**: when `billingChoice` is set, only candidates supporting that billing choice are eligible (`billing-choice-mismatch`).
  - **Provider health**: providers marked `outage`, `connection-lost`, or `rate-limited` via `PUT /provider-routing/providers/:provider/health` are skipped.
  - **Actual provider independence**: for `role: 'reviewer'`, candidates matching the Implementer's actual provider (passed explicitly or loaded from the latest `implementer` routing session of the Run, including after a fallback switch) are rejected (`reviewer-independence-violated`).

## Effort Escalation, Tier Escalation, Fresh-Session Handoff, and Human Intervention

- Model and effort never change mid-session. `POST /provider-routing/sessions/:sessionId/escalate` closes the prior session (`handed-off`) and opens a fresh session with a persisted `handoffSummary`:
  - `ci-failure`: same model, one effort level up (`low` → `medium` → `high`); if effort is already `high`, escalates one tier up (or to human intervention if already at `top`).
  - `review-rejection`: one tier up (`cheap` → `mid` → `top`); if already at `top`, escalates to human intervention (`top-tier-exhausted`).
  - `provider-outage` / `connection-lost`: marks the failing provider unhealthy and switches to the first eligible fallback (preserving allowlist, confidentiality, billing choice, and reviewer independence) in a fresh session.
- Whenever top tier fails, the retry loop limit is reached, or no eligible provider exists, the session is marked `escalated-to-human` and an audit record is persisted in `provider_routing_interventions` (`GET /provider-routing/interventions`, `GET /runs/:jiraKey/:run/provider-routing`).

## Capability diagnostic boundary (#184, defensive scope only)

The current account validation can distinguish a pinned model absent from its latest verified, nonempty, uncapped advertisement from incomplete or unverified metadata. This is a pre-dispatch diagnostic, not proof of a capability refusal: the advertised model list may be incomplete, and generic ACP errors, rejected or unconfirmed model selection, permission, policy and safety refusals, and unknown failures cannot establish an eligible alternative. Both capability diagnostics deny dispatch with fixed, payload-free operator-review reasons and enter the existing failure/recovery path; this change does not create a new hold workflow. Existing role, policy, owner-grant, billing, budget and capacity checks are unchanged, and no session or provider switch is introduced for these failures. Existing #141 verified quota/outage handling remains separate. A positive capability-mismatch routing path requires an independently verified structured provider contract and separately approved admission; it is not implemented or claimed by this change.
