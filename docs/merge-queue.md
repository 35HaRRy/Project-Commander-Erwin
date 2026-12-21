# Native GitHub Merge Queue

The merge-and-deploy step uses GitHub's native merge queue when the implementation produced a pull request, the repository supports Merge Queue and the human-approved revision is still the PR head. This native path never calls GitHub's direct merge endpoint; repositories confirmed as ineligible use the serialized fallback instead.

## Eligibility and protection

Before queueing, the worker verifies all of the following against the target repository and branch:

- the repository owner, visibility and plan support merge queues;
- the target branch is protected;
- merge queue is enabled for that branch;
- at least one status check is required, so GitHub must validate the merge group that combines the current base branch with the approved pull-request head before merging.

Unsupported repositories, missing configuration, inconclusive GitHub responses and GitHub service failures are recorded as distinct outcomes. Configuration failures stop the step. Temporary or uncertain outcomes are retried only after the current PR and queue state are read again.

## Approved-head binding

The approved revision is the full 40-character pull-request head SHA recorded by the human-approval step. `enqueuePullRequest` is called with `expectedHeadOid` set to that exact SHA. Every queue poll compares the current PR head (`headRefOid`) with the approved SHA. A queue entry's `headCommit` and `baseCommit` are the synthetic merge-group commits GitHub tests together (and can be absent while the group is created); they are durable evidence, not the approved PR head. If the PR head moves, the run does not merge that revision.

Queue state, branch protection evidence, attempts, the approved revision and the resulting merge commit are stored in `merge_queue_runs` and exposed at:

```text
GET /runs/:jiraKey/:run/merge-queue
```

## Uncertain GitHub outcomes

GitHub can accept an enqueue request while the response is lost or incomplete. The worker therefore reconciles before retrying: it reads the PR and merge-queue entry again and continues with the existing entry when GitHub already queued or merged the approved head. It does not blindly repeat `enqueuePullRequest`, which prevents duplicate queueing and duplicate merge attempts after retries.

## Conflict recovery

An `UNMERGEABLE` queue entry is a new-code situation. The same Run returns to implementation on the same branch and pull request with the Run's pinned implementer account and model. The worker first fetches and merges the current target branch into that branch; conflicts outside the planned write scope stop for human attention instead of widening the Implementer's authority. The correction handoff then requires resolution of any remaining conflict and semantic compatibility with the combined result. Upstream-only files introduced by that merge are not treated as Implementer writes. After implementation produces a new head:

1. CI verifies the corrected head;
2. independent review approves it;
3. the supervisor gives renewed human approval bound to the current verified and reviewed head, including any follow-up fix produced while refreshing that evidence;
4. only then is the newly approved head queued again.

Repeated conflicts are bounded and then block the run for human attention rather than merging outside the queue.

GitHub also removes a pull request from the queue when merge-group checks fail, time out or no longer satisfy branch requirements. When an entry disappears before merge, the worker treats the combined result as a correction case rather than queueing the unchanged approved head again.

The target branch is the pull request's current `baseRefName`, not merely the configured default branch. Retargeted pull requests therefore use the protection and merge queue of the branch they will actually merge into, and conflict correction merges that same target branch. Because `enqueuePullRequest` cannot pin the base branch, the activity rereads the PR immediately after enqueue and while polling; a retarget makes the outcome uncertain, fails the attempt, and requires a reconciled retry that reinspects the new target before any merge can proceed.

## Repositories without Merge Queue

When GitHub confirms that Merge Queue is unsupported for the repository owner, visibility and plan, the merge-and-deploy step uses the serialized fallback described in [serialized-merge.md](serialized-merge.md). Eligible repositories that merely have Merge Queue disabled remain configuration errors, and service or inconclusive probes never select the fallback.

## Cancellation

Run cancellation reconciliation reads the current pull request before cleanup, even when the durable record is already `failed` after a poll timeout or another retryable outcome. If the pull request is still queued or merging, cleanup calls GitHub `dequeuePullRequest` and rereads the result before completing cancellation, even when the head moved after approval; cancellation must not leave unapproved code able to merge. GitHub reporting queue membership without entry details is uncertain and is never accepted as a successful dequeue. Once a dequeue is confirmed, cleanup retries are idempotent and preserve the dequeued revision evidence instead of overwriting it with a generic empty-queue result. An uncertain dequeue response is reconciled the same way as an uncertain enqueue response, so a lost response does not produce a duplicate mutation. If GitHub already merged the pull request, the merge evidence is preserved and cancellation cannot undo it.

## Fixture verification

For an existing PostgreSQL volume, apply `db/021-merge-queue.sql` before starting the API; fresh Compose volumes run it through initdb.

`npm run test:merge-queue` uses local GitHub API fixtures. It verifies capability/protection classification, exact-head enqueueing, combined-check waiting states, merged evidence, conflict recovery order, stale-head rejection, retargeted-base handling, queue removal recovery, cancellation dequeueing and uncertain-enqueue/dequeue reconciliation. It does not use a real merge queue or real credentials.

Repositories that use this pilot must run their required CI workflow on `merge_group` events as well as pull requests. This repository's CI workflow includes that trigger.
