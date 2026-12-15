# Human PR approval

Issue #16 adds the supervisor decision gate for a reviewed pull request. The Lead requests approval only after native implementation has a PR, CI has verified the current head, and the independent reviewer has approved that same head.

## Evidence and binding

The decision request is bound to the Run, gate `pr-approval`, and the exact 40-character PR head SHA. Its evidence URL is:

```text
GET /runs/:jiraKey/:run/pr-approval
```

The response records the plan hash, specification, acceptance criteria, intended files and subtasks; the PR number, branch and head; the CI rounds and verified head; and the independent review rounds, provider and reviewed head. Slack and dashboard replies use the same first-valid-reply decision gate, with a decision round distinguishing a fresh request when the same SHA later returns. A rejection is invalid without a reason, duplicate replies receive the recorded decision, and replies for another Run, gate, revision or decision round are stale.

## Rejection correction

A supervisor rejection records the actor, revision, reason and decision time, then returns work to implementation as a correction on the same branch and PR in the same Run. If the PR head changes before that correction starts, the rejection is treated as stale and verification/review move to the new head instead of applying old-head feedback to it. The correction handoff tells the implementer not to create a replacement Task or PR. After the correction pushes a new head, CI and independent review must approve it before the supervisor receives a fresh approval request.

## Stale approval invalidation

Migration `db/017-pr-approval.sql` creates `pr_approval_runs`, keyed by `(jira_key, run)`. It stores every approval round, the evidence snapshot, the approved revision and the approving supervisor. While approval is pending a long-running watcher activity validates the PR head without adding polling timers to workflow history, and the Lead validates it again before acting on an accepted reply; a change invalidates the pending round, refreshes verification and independent review, and sends a fresh request. Immediately before merge the Lead reads the PR head again. If it differs from the approved revision, the approved round is invalidated and retained for audit, verification and independent review are refreshed for the new head, and merge readiness waits for a fresh supervisor approval. A stale approval is never used for a changed head.
