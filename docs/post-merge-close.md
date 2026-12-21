# Post-merge Run summary and close

Stage 1 closes a merged Task through two durable activities after the native merge queue confirms a merge.

## Evidence recorded

`completePostMerge` reconciles the merge-queue record with GitHub before writing `post_merge_runs`:

- lead time from the actual recorded Jira Ready transition (falling back to scheduler eligibility only when the webhook evidence is absent, then intake for older evidence) to the confirmed merge timestamp;
- exact human wait across every durable human decision request, including PR approval, plan, clarity, dependency and budget approvals;
- CI rounds and failed rounds from verification evidence;
- independent review rounds;
- changed files from the merged pull request;
- settled budget spend in micro-USD;
- outcome (`merged`, or `failed` when a required deployment fails);
- documentation changes under `docs/` or `README*`;
- retro proposals, including stored agent Task proposals and CI/review rework observations.

The rendered report is stored before any Jira write. Report evidence, merge identity, metrics and links are immutable after that first durable write; close retries may update only close status, Jira synchronization state and detail. `GET /runs/:jiraKey/:run/post-merge` exposes the durable record and report hash.

## Deployment rule

A Task without the `deploy` label skips deployment evidence. A Task with `deploy` waits for the merge commit deployment to reach success or failure before the summary is completed. When the admitted project has `deploy.enabled` and a target alias, only the GitHub deployment whose environment matches that configured target decides the result. A failed deployment is preserved in the Run outcome instead of being hidden.

## Jira close idempotency

`closeMergedRun` first atomically reserves the durable close state. An overlapping timed-out retry is refused before entering the external write path twice; Temporal retries remain available beyond the stale ten-minute reservation, which can then be reclaimed after the original attempt is no longer expected to be running. The activity then writes the report comment with the `pc-erwin-post-merge-report` comment property, then transitions the issue to `Done` (or `Failed` for a failed deployment outcome). Retries first reconcile existing Jira state:

- an already-closed issue is not transitioned again;
- an existing marked comment is updated instead of posted again;
- ambiguous comment or transition responses are safe to retry because the next attempt inspects Jira before writing;
- the PostgreSQL copy of the report is never replaced or deleted by close retries.

The Jira site is either a static `JIRA_BASE_URL` or the project routing record already used for intake. Existing merged Runs keep that routing even when the project later stops admitting new intake. When the record supplies a scoped Jira Cloud ID, the close uses the Atlassian gateway for that project. Post-merge activity retries are bounded, while permanent GitHub/Jira rejection or missing transition configuration fails non-retryably for human attention.

Local simulation remains unchanged when no confirmed native merge record exists. Real GitHub/Jira writes require their existing environment credentials; tests use fixtures only.
