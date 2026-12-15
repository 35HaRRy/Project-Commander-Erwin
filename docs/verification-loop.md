# CI verification loop

The verification step evaluates the current pull-request head before a Run may continue to independent review. It treats tests, lint and security as required checks, filters stale results, retries transient CI states with backoff, returns actionable failures to the same Implementer/Run, and blocks the Run at the three-round limit.

## Required checks

The default required checks are named `test`, `lint` and `security`. A deployment can override the exact GitHub check names with `VERIFICATION_REQUIRED_CHECKS`, a JSON array of either check names or `{ "name": "...", "kind": "tests|lint|security" }` objects. Missing entries default to the `tests` kind.

The loop reads both GitHub check runs and commit statuses for the PR head. A check passes only when the current-head result is successful (or explicitly neutral/skipped). Results for an older head are retained as evidence but do not fail or satisfy the current round.

## Retry and correction behavior

- Empty, pending, cancelled, timed-out and infrastructure-error results are retried with bounded exponential backoff inside the verification activity (starting at five seconds, capped at one minute, for up to ten assessments by default). Each polling attempt rereads the PR head, and the head is confirmed again after checks are listed, so a push during polling restarts assessment on the replacement commit instead of accepting results for the replaced head.
- GitHub rate limits, network errors and 5xx responses are transient activity errors, so Temporal retries the activity without first writing a terminal Run failure or consuming a correction round.
- If a current-head result is still missing after polling is exhausted, that check is a permanent verification failure rather than a stale result.
- A permanent failure creates a handoff that names the failing checks, details, evidence links and the same branch/PR. The Implementer resumes the same branch with empty red/green checkpoints and receives the handoff in its task description. Before correcting, the worker fetches the implementation branch when the failed head is not local, then advances a clean worktree only when its existing implementation commit is an ancestor of that PR head; dirty or divergent workspaces fail closed instead of discarding commits. Its isolated red/green verification uses the current workspace head—the failed PR head at correction start, or the existing correction commit when a retry resumes after commit—allowing the existing implementation commit to be corrected.
- Correction effort is derived from the routed effort and rises by round, capped at `high`; the correction session receives it as `CLAUDE_CODE_EFFORT_LEVEL`. A correction counts only when it creates a new PR head commit.
- A passing later round moves the Run on to independent review. At round three, the Run is Blocked, the escalation is persisted, and the configured supervisor receives a Slack notification when Slack delivery is configured.
- If the verification activity is retried after a worker failure, completed correction rounds resume from durable evidence while an incomplete round is reassessed at the current PR head; terminal verified or blocked records are not rerun.

## Durable evidence

Migration `db/012-verification-loop.sql` creates `verification_runs`, keyed by `(jira_key, run)`. The table records mode, status, current round, required checks, PR target, every verification round, correction outcome and the final supervisor escalation. The event writer can insert and update allowed columns but cannot delete or truncate the evidence; readers receive SELECT-only access.

The API exposes the current evidence at:

```text
GET /runs/:jiraKey/:run/verification
```

A `404` means the Run has not entered the verification loop. Simulated records use `mode: "simulated"`; native implementation records use `mode: "native"`. Simulation fixtures never substitute for GitHub verification once a native implementation PR exists.

## Local demonstration

The Compose simulation includes deterministic demonstrations required by the verification contract:

```bash
docker compose up --build --wait
node --test test/compose.test.mjs
```

The `corrected` scenario ignores a stale security failure, retries a transient test timeout, corrects round one at higher effort, reaches round two verification and continues to independent review. The `persistent-failure` scenario records two correction rounds and reaches Blocked at round three without entering independent review.

After verification, the mandatory [independent review](independent-review.md) reassesses the verified PR with a fresh cross-provider reviewer.
