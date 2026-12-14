# ADR-0012: Serialize merges where GitHub Merge Queue is unavailable

- Status: Accepted
- Date: 2026-12-14
- Amends the queue requirement in [ADR-0010](0010-merge-queue-and-reapproval.md) for repositories without access to GitHub Merge Queue.

## Context

[GitHub limits merge queue availability](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) to public repositories owned by organizations and private repositories owned by organizations on GitHub Enterprise Cloud. PC Erwin also needs to deliver Tasks into personal repositories. Two PRs can each pass CI against the same base and break the target branch when combined.

## Decision

Check repository capabilities during onboarding and verify the applicable branch rules before merge. Use GitHub Merge Queue wherever supported. A temporary outage, missing configuration or an inconclusive capability check requires retry or human resolution.

Where GitHub Merge Queue is unavailable, Leads coordinate through Temporal to admit one PR per repository and target branch at a time. The queue survives retries and worker restarts. Other target branches can progress independently.

1. Require independent review and human approval for the proposed change. At the front of the queue, re-read the PR head, target branch and protection rules.
2. Require GitHub to enforce up-to-date branches and passing required checks at merge time. If either requirement cannot be enforced, mark the Task Blocked, explain the missing protection and notify the supervisor. Resume after the supervisor resolves the missing requirement.
3. Bring a stale PR up to date by merging the target branch into the PR branch. Run CI on the updated result. A conflict returns the Task to implementation, followed by verification, fresh independent review and renewed human approval. A changed implementation also invalidates earlier approval.
4. Merge against the expected PR head under the required branch rules. If the head or target moved, reassess the change and checks before retrying. Reconcile an uncertain merge result with GitHub before advancing the queue.

## Consequences

When PRs A and B pass against the same base and A merges first, B must pass against the new base containing A. If a contributor updates the target outside PC Erwin, GitHub's strict branch rules guard the interval between the Lead's last read and the merge. The fallback adds CI runs and requires durable queue coordination. The module concurrency rule in ADR-0010 still applies.
