# Model policy and review consent (issue #132)

**Goal:** Enforce one Project model policy at intake and at every model call, and allow same-provider review only under scoped consent (ADR-0013).

**Confirmed gaps**

- Jira Runs never carry the registered Project policy, so their calls are unrestricted.
- A missing policy, or an empty list in assignment validation, permits every provider.
- The policy is not pinned, and later restrictions do not reach running Runs.
- Without a second provider a Run fails; there is no hold or consent.

**Already met (kept):** provider separation at three layers, free-model rejection on confidential Projects, read-only fresh Codex review, mandatory human PR approval.

**Design**

1. `provider-policy.ts`: combine policy sources to the strictest result; one violation check shared by validation, routing, capacity fallback and execution.
2. `project-policy-store.ts`: pin the admitted policy per Run; every call combines the pin with the current Project policy.
3. `agent-execution.ts`: `authorize()` re-resolves account, billing and policy. Every ACP runner calls it before each prompt.
4. `review-consent.ts`: pure Reviewer selection. `review-consent-store.ts`: consent, holds and notices. Database triggers expire consent on provider restoration, so a restoration between Runs is not missed.
5. Workflows wait on a signal with a backoff timer behind the `model-policy-review-consent` patch.
6. API and Settings card for Continue and Revoke; Slack notice through the existing n8n delivery.

**Verification:** unit tests for selection and policy, PostgreSQL tests for consent lifecycle and constraints, Compose test for hold, worker restart, Continue, revocation and restoration, then the full `npm test`, `test:replay` and `test:slack-compose`.
