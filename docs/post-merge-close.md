# Post-merge Run summary and close

Stage 1 closes a merged Task through two durable activities after the native merge queue confirms a merge.

## Evidence recorded

`completePostMerge` reconciles the merge-queue record with GitHub before writing `post_merge_runs`:

- lead time from intake start to the confirmed merge timestamp;
- exact human wait recorded by PR approval rounds;
- CI rounds and failed rounds from verification evidence;
- independent review rounds;
- changed files from the merged pull request;
- settled budget spend in micro-USD;
- outcome (`merged`, or `failed` when a required deployment fails);
- documentation changes under `docs/` or `README*`;
- retro proposals, including stored agent Task proposals and CI/review rework observations.

The rendered report is stored before any Jira write. Report evidence, merge identity, metrics and links are immutable after that first durable write; close retries may update only close status, Jira synchronization state and detail. `GET /runs/:jiraKey/:run/post-merge` exposes the durable record and report hash.

## Deployment rule

A Task without the `deploy` label skips deployment evidence. A Task with `deploy` waits for the merge commit deployment to reach success or failure before the summary is completed. A failed deployment is preserved in the Run outcome instead of being hidden.

## Jira close idempotency

`closeMergedRun` writes the report comment with the `pc-erwin-post-merge-report` comment property, then transitions the issue to `Done` (or `Failed` for a failed deployment outcome). Retries first reconcile existing Jira state:

- an already-closed issue is not transitioned again;
- an existing marked comment is updated instead of posted again;
- ambiguous comment or transition responses are safe to retry because the next attempt inspects Jira before writing;
- the PostgreSQL copy of the report is never replaced or deleted by close retries.

Local simulation remains unchanged when no confirmed native merge record exists. Real GitHub/Jira writes require their existing environment credentials; tests use fixtures only.
