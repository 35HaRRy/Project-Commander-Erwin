# Labelled deployment, service health verification, and human-approved rollback

After a confirmed merge, PC Erwin deploys a change **only** when both conditions hold:

1. The Task carries the `deploy` label (case-insensitive).
2. The admitted project has `deploy.enabled = true` and a non-empty `deploy.target`.

When either condition is absent, deployment is skipped and recorded durably in `deployment_runs` (`status = 'skipped'`, `deploy_required = false`) before `post-merge` and `close`.

## Idempotent deployment and smoke verification

- Every labelled deployment derives a deterministic `idempotency_key` from `(jiraKey, run, target, mergeCommitSha)` and sends it in the `Idempotency-Key` HTTP header to the configured deployment provider.
- Activity retries and duplicate deliveries reuse the durable `deployment_runs` record instead of triggering a second deployment.
- Once deployment succeeds, PC Erwin runs a post-deploy service health smoke check (`phase=post-deploy`).
  - **Smoke success:** recorded as `status = 'succeeded'` before `post-merge` and `close`, yielding Run outcome `merged`.
  - **Deployment or smoke failure:** recorded as `status = 'rollback-proposed'` with a durable `rollback_proposal` containing the target, failed revision, previous healthy revision, failure reason, and evidence URL. PC Erwin never rolls back automatically.

## Human-approved rollback and intervention surfacing

- When a rollback is proposed, the Lead workflow waits on the standard human decision gate (`gate = 'rollback-approval'`, actions `approve` / `reject`), bound to the Run, execution ID, and rollback proposal revision, with supervisor identity checks and reminders.
- **Approval:** PC Erwin executes an idempotent rollback (`Idempotency-Key` scoped to `(jiraKey, run, target, rollbackToRevision)`), then runs a post-rollback recovery smoke check (`phase=post-rollback`).
  - Recovery smoke passes: recorded as `status = 'rolled-back'` (`intervention_required = false`).
  - Rollback or recovery smoke fails: recorded as `status = 'rollback-failed'` (`intervention_required = true`) and surfaced for operator intervention.
- **Rejection:** Recorded as `status = 'intervention-required'` (`intervention_required = true`) with the rejecting supervisor's identity and reason, and surfaced via `GET /deployments/interventions` and supervisor escalation notifications.
- In every case, the final deployment outcome is durably stored in `deployment_runs` before `post-merge` and `close` run, and `completePostMerge` projects that recorded outcome into `post_merge_runs` and Jira closure.

## API endpoints

- `GET /runs/:jiraKey/:run/deployment` — returns the durable deployment, smoke check, rollback proposal, human decision, rollback execution, recovery verification, and intervention status for a Run.
- `GET /deployments/interventions` — lists all Runs requiring operator intervention (rejected rollbacks or failed recoveries).

## Configuration

Set `DEPLOY_PROVIDER_URL`, `DEPLOY_SMOKE_URL`, and `DEPLOY_ROLLBACK_URL` (HTTPS, or loopback HTTP for local fixtures) together with an optional `DEPLOY_PROVIDER_TOKEN` on the worker to enable HTTP deployment and smoke execution. Tests use local HTTP fixtures only.

## Database migration

Fresh Compose volumes apply `db/032-deployments.sql` automatically. For an existing PostgreSQL volume, apply the migration once before starting the upgraded API:

```sh
docker compose exec -T postgres psql -U erwin -d erwin -v ON_ERROR_STOP=1 \
  -f /docker-entrypoint-initdb.d/032-deployments.sql
```
