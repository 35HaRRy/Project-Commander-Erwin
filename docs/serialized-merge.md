# Serialized merges without GitHub Merge Queue

Repositories that cannot use GitHub Merge Queue use the serialized fallback in the merge-and-deploy step. A repository is eligible for this path only when GitHub confirms that Merge Queue is unsupported for its owner, visibility and plan. A temporary GitHub outage, an inconclusive capability probe or missing Merge Queue configuration on an eligible repository never selects the fallback.

## Durable lane admission

PC Erwin creates one durable lane per repository and target branch in `serialized_merge_lanes` and records each Run in `serialized_merge_runs`. PostgreSQL lane locking and the partial unique index on active rows admit at most one pull request for that repository and target branch at a time. Different target branches progress independently. Queue position, attempts, branch-protection evidence, the approved head, the observed target-branch head and merge results survive activity retries and worker restarts.

## Protection requirements

Before entering the lane, the worker requires all of the following on the target branch:

- GitHub reports the branch as protected;
- required status checks are present;
- strict required-status-check policy is enabled, so GitHub requires the pull request branch to be current before merging.

If any requirement is missing, no branch or merge mutation is attempted. The serialized merge is marked blocked, the missing protection is recorded, and the supervisor is notified through the Slack/n8n escalation with a link to the pull request. The merge-and-deploy workflow then keeps the Run open and rechecks the durable lane until the restored protections allow it to resume; when protection blocks a renewed approval after conflict correction, the retry resumes that renewed revision and preserves the correction rounds already consumed rather than resetting the conflict budget.

## Merge sequence

At the front of the lane the worker rereads the pull request, target branch and head. It merges the target branch into the pull-request branch. Every new merge head returned or recovered from that update is accepted only when its parents fit the expected previous head and target head and a local Git merge-tree comparison proves that its tree is exactly the clean mechanical merge of those commits, so extra unapproved edits cannot be hidden in a merge commit. The update request pins the observed target head SHA, so a concurrent target advance cannot change the merge input or invalidate the unchanged implementation approval; a failure to read the new commit or a transient local validation failure is retried rather than treated as unapproved content, while permanent local validation tooling failures release the lane as configuration errors. Required checks are evaluated against that exact head and, when GitHub branch protection names a specific GitHub App, only observations from that App can satisfy or fail that required check. If the target branch moves before a conflicting update completes or while checks run, the update and checks are repeated against the current target before implementation correction. If the pull request is retargeted before the direct merge, the lane is released for reassessment instead of merging through the old target.

Only after the checks pass on the current combined result does the worker re-read branch protection and reassess the current required checks. It then calls GitHub's direct merge endpoint with `sha` pinned to the expected pull-request head. GitHub's branch rules remain the enforcement boundary for currency and passing checks. If the pull-request head moves unexpectedly, the worker does not merge it. If the target moves, the combined result is reassessed before another attempt.

## Uncertain outcomes and restarts

Network failures, timeouts and transient HTTP results after a mutation are uncertain. The worker rereads GitHub before continuing or retrying:

- a branch update whose response was lost is reconciled through the same exact mechanical-merge proof before it is accepted;
- a direct merge that actually merged the pull request is recorded as merged instead of being repeated;
- otherwise the activity fails retryably while the lane state remains durable.

A restarted worker resumes from `serialized_merge_runs`; it does not enqueue a second lane entry or blindly repeat a mutation whose result may already exist.

## Conflict recovery

A textual conflict while merging the target branch, failing CI on the combined result, or a required check that ends as `timed_out`, `startup_failure` or `cancelled` on the current combined head is new implementation work. The lane is released and the handoff returns the same branch and pull request to implementation. The corrected head must then pass CI, independent review and fresh human approval before it can enter the serialized lane again. The same recovery loop and round bounds used by native Merge Queue apply.

Run cancellation releases a waiting or active lane after checking GitHub. If GitHub already merged the pull request, that merge evidence is preserved; cancellation cannot undo the merge.

## Fixture verification

The `migrate` Compose service applies `db/023-serialized-merge.sql` automatically on startup, to fresh and existing PostgreSQL volumes alike; see [schema migrations](local-simulation.md#schema-migrations). `npm run test:serialized-merge` uses local fixtures plus the Compose PostgreSQL service. It covers protection validation, competing durable lanes, retargeted lanes, target updates outside PC Erwin, worker restart recovery, uncertain direct-merge reconciliation, pinned target heads and obsolete conflicts during concurrent target advancement, commit-read outage recovery, App-specific check matching, mechanical merge-tree validation, unexpected-head rejection, conflict handoff and failing combined CI. `npm run test:merge-queue` additionally verifies that confirmed unsupported repositories select the fallback while service outages do not.
