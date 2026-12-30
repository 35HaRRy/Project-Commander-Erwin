# ADR-0013: Allow same-provider review with explicit Project consent

- Status: Accepted
- Date: 2026-12-29
- Amends the reviewer rule in [ADR-0006](0006-llm-routing-and-escalation.md) and [ADR-0007](0007-agent-roles.md). Agreed in issue #132.

## Context

The Reviewer must use a different provider from the Implementer. A Project with one permitted or connected provider cannot satisfy that rule, and a provider outage breaks it temporarily. Failing the Run loses the work. Reviewing silently on the same provider removes a safeguard without anyone deciding to.

## Decision

- A Run without an eligible second provider is held. The dashboard offers **Add a model provider** or **Continue**. It continues when a second provider becomes eligible or an authorized user selects **Continue** for the Project. Continue clears only this hold. Zero eligible providers or an unreadable policy cannot be overridden.
- Reviewer preference: another provider, then another model on the same provider, then an isolated session on the same model. The last two require active consent.
- **Standing consent** applies when no second provider is available to the Project. It persists across Runs and restarts, does not repeat the warning, and expires when a second provider returns.
- **Outage consent** applies when a second provider is connected but interrupted, including exhausted quota. It lasts only for that interruption; a later outage needs a new decision.
- Native ACP failures do not by themselves establish provider health. An advertised, bounded (five seconds) `auth/status` probe explicitly reporting `unauthenticated` after a failed request is evidence for the selected account only. The worker marks only that account's exact connection revision and validation receipt unavailable and reselects or enters the normal Project hold. A successful operator subscription validation restores it. Other ACP failures (including unverified rate limits, transport exits, and unknown/unsupported status probes) retain the existing failure/manual health path; no provider-wide health state is changed automatically.
- Restoration checks persisted executable model evidence and billing opt-in, including a paid account selected by the existing default role resolver. An unrelated paid account cannot expire consent.
- A Project `admin` can grant and revoke consent. Revocation applies to the next review session.
- Consent changes provider separation only. The provider allowlist, confidentiality, billing and reviewer tier rules still apply to every model call.
- Every review stays read-only, starts a fresh session without Implementer history, and is followed by human PR approval.
- The dashboard shows holds and consent history. Slack tells the supervisor when work is held and when consent expires. An expiry that happens while no Run is active is sent with the Project's next Run.

## Consequences

- Single-provider Projects can deliver work, with a recorded person accepting the weaker review.
- Same-provider evidence is always tied to the consent that allowed that particular review session. Each retained round stores its original Reviewer model and authorization even after reselection, expiration, or a different consent. The database rejects mismatched Project consent, missing same-provider authorization and reassignment of retained session evidence; pre-consent historical rounds are marked independent without inventing a model id.
- The Claude Code reviewer is limited to its read, glob and grep tools and ignores repository settings. A review that changes the workspace is rejected.
- A held Run keeps its place in work in progress until someone acts.
