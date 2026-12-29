# Post-merge Run summary and close

Stage 1 closes a merged Task through two durable activities after durable merge evidence confirms a merge, whether the merge used the native queue or the serialized fallback.

## Evidence recorded

`completePostMerge` reconciles the durable merge-queue or serialized-merge record with GitHub before writing `post_merge_runs`:

- lead time from the actual Jira Ready transition evidenced by webhook changelog/create metadata (falling back to the earliest observed Ready state when transition evidence is absent, then intake for older evidence) to the confirmed merge timestamp;
- exact human wait across every durable human decision request, including PR approval, plan, clarity, dependency and budget approvals;
- CI rounds and failed rounds from verification evidence;
- independent review rounds;
- changed files from the merged pull request, paginating through the GitHub API maximum of 3,000 file entries;
- settled budget spend in micro-USD, including the deterministic final cost of the post-merge and close control steps projected from the same budget inputs later used for their settlements;
- outcome (`merged`, or `failed` when a required deployment fails);
- deployment status, target, link and smoke-test result;
- documentation changes under `docs/` or `README*`;
- retro proposals, including stored agent Task proposals linked to their proposal collection and generated CI/rework observations linked to the durable post-merge record containing them.

The rendered report is stored before any Jira write. Report evidence, merge identity, metrics and links are immutable after that first durable write. Merge identity is anchored to the repository, pull request, approved head revision and merge timestamp, so a later GitHub backfill of a previously null merge commit SHA reconciles as the same merge while conflicting non-null commit evidence is refused; close retries may update only close status, Jira synchronization state and detail. `GET /runs/:jiraKey/:run/post-merge` exposes the durable record and report hash.

## Deployment rule

A Task without the `deploy` label skips deployment evidence. A Task with `deploy` waits for the merge commit deployment to reach success or failure before the summary is completed. If GitHub temporarily omits the merge commit SHA in the documented backfill state, deployment evidence collection remains retryable and reconciles the confirmed merge again instead of failing permanently before waiting. When the admitted project has `deploy.enabled` and a target alias, only the GitHub deployment whose environment matches that configured target decides the result. GitHub deployment success alone carries no smoke-test result, so a `deploy` Task in a project without PC Erwin deployments closes as `Blocked`. A failed deployment is preserved in the Run outcome instead of being hidden. The Lead closes the Task as `Blocked` when the deployment needs intervention or has no passed smoke test, `Awaiting Human` when a rollback awaits approval, or `Failed` after a rollback. The scheduler terminal outcome is `failed`, so dependent work is not released as though the deployment succeeded.

## Jira close idempotency

`closeMergedRun` first atomically reserves the durable close state and holds a PostgreSQL advisory close fence across the external write path. The fence connection comes from a worker-owned two-connection pool that is closed with the worker, so slow Jira reconciliation cannot occupy the shared activity pool used by unrelated intake, merge, budget and scheduler work. An overlapping timed-out retry is refused before entering that path twice; even if the original activity outlives its Temporal timeout, it still holds the database fence, so a retry cannot concurrently post the report. Temporal retries remain available beyond the stale ten-minute reservation, which can be reclaimed after the original database fence is released. The activity verifies that the Jira Run number in `JIRA_RUN_FIELD` still belongs to the closing Run before comment reconciliation, again immediately before writing the report comment, and again immediately before transitioning; an older Run neither comments on nor transitions a reopened Task owned by a newer Run. It then writes the report comment with the `pc-erwin-post-merge-report` comment property, then transitions the issue to `Done` (or the status the deployment evidence requires). Retries first reconcile existing Jira state:

- an already-closed issue is not transitioned again;
- an existing marked comment is updated instead of posted again;
- ambiguous comment or transition responses are safe to retry because the next attempt inspects Jira before writing;
- the PostgreSQL copy of the report is never replaced or deleted by close retries;
- close heartbeats start before waiting for the isolated fence pool, make workflow cancellation observable to queued and in-flight Jira requests, and cancellation is checked again before the final transition write.

The Jira site is either a static `JIRA_BASE_URL` or the project routing record already used for intake. Existing merged Runs keep that routing even when the project later stops admitting new intake. When the record supplies a scoped Jira Cloud ID, the close uses the Atlassian gateway for that project. Post-merge activity retries are bounded, while permanent GitHub/Jira rejection, Run ownership mismatch, missing transition configuration or missing/malformed routing for configured Jira close fails non-retryably for human attention. `JIRA_RUN_FIELD` is required whenever post-merge Jira credentials are configured.

Local simulation remains unchanged when no confirmed durable merge record exists. If a merged standalone Run has no post-merge Jira configuration at all, close remains unavailable and the workflow uses its simulated close fallback rather than failing after the merge; once Jira close credentials are configured, missing or wrong project routing is a configuration failure instead. Real GitHub/Jira writes require their existing environment credentials; tests use fixtures only.

## Database migration

The `migrate` Compose service applies `db/024-post-merge.sql` automatically on startup, to fresh and existing PostgreSQL volumes alike. See [schema migrations](local-simulation.md#schema-migrations).

Until it is applied, `/health` reports the API as unhealthy because post-merge evidence and human decision request timing cannot be durably recorded.
