# ADR-0013: Allow same-provider review with explicit Project consent

Accepted 2026-12-29. Amends the provider separation rules in [ADR-0006](0006-llm-routing-and-escalation.md) and [ADR-0007](0007-agent-roles.md).

Strict provider separation prevents a Project with one eligible provider from starting any work. Keep separation as the default. When only one provider is eligible, hold new work for that Project and offer **Add a model provider** or **Continue** in the dashboard, with a Slack notification. Continue clears only this hold.

Prefer a different provider and model. With consent, use a different model from the same provider next, then the same model in a fresh, isolated session. The Reviewer always works read-only without the Implementer's conversation history. Reviewer tier requirements, human PR approval, confidentiality and the provider allowlist still apply. Zero eligible providers or an unreadable policy cannot be overridden.

Persist consent for a configured single provider across restarts without repeating the warning. Allow revocation in Settings. For an outage or exhausted quota, consent lasts only for that interruption. When a second provider becomes eligible, restore provider separation and expire the exception. A later loss requires fresh consent.
