# ADR-0004: Task lifecycle, gates and loop limits

- Status: Accepted
- Date: 2026-11-30 (clarity gate, risk label, statuses 2026-12-03)

## Context

Task steps were scattered across notes, with open questions: should every task start with grilling, who decides, when is a plan approved by a human, and how do review loops end. Status names differed between Jira ("Awaiting human approval") and the dashboard ("pending", "scheduled").

## Decision

- An 11-step lifecycle: intake, triage, clarity gate, plan, implement, verify, independent review, human approval, merge/deploy, post-merge, close.
- **Clarity gate:** grilling is not done for every task. A DoR check runs; if it finds gaps, the user chooses "grill" or "start as is".
- **Risk label:** set by triage when the change touches authorization, payments, data deletion/migration, CI/deploy/infrastructure configuration or secret files; humans may add it. Risk-labelled plans need human approval.
- **Loop limit:** verify and review loops run at most 3 rounds, then escalate to the human.
- **Deploy** happens after merge, only with the `deploy` label (not from the feature branch).
- **One status list** for Jira and the dashboard: Ready, In Progress, Awaiting Human, Waiting, Blocked, Failed, Done, Cancelled.
- The Lead updates Jira status from the agent's action, its result, or the current superpowers skill step.
- Idempotency key is `Jira key + run number`, so a reopened task can start a new run.

## Consequences

- Human time is spent only where a gate requires it.
- Unbounded agent loops are impossible.
- Status reporting is consistent across tools.
