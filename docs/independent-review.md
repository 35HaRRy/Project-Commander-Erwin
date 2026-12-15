# Independent review

The `independent-review` lifecycle step is mandatory after CI verification for a native implementation PR. It starts a fresh Codex ACP session against the implementation worktree. That session is read-only: the client advertises no write-file or terminal capability, and every permission request is denied. Codex reviews the Claude Code change against the approved specification, acceptance criteria, current CI verification evidence, and the reviewed pull-request base-to-head diff for the PR's current target branch. The host fetches the PR head before and after the review; a mismatch fails the review rather than approving stale code. Provider independence is enforced in the workflow evidence: the implementer is `claude-code` and the reviewer is `codex`. The project provider allowlist must permit OpenAI before any code or diff evidence is sent to Codex.

## Tiers and severity

The reviewer uses at least the mid tier. Risk-labelled, security-sensitive work uses the top tier. Every finding must include:

- `severity`: `critical`, `major`, `minor`, or `note`
- `location.path` and optionally `location.line`
- `detail` explaining the defect

`critical` and `major` findings block approval. They are returned to the Claude Code implementation in the same Run, on the same branch and PR, with a handoff containing every blocking location and severity. The recorded correction tier is one level higher than the implementation that produced the rejected approach; the implementer receives the corresponding higher effort and Claude model alias (`haiku`, `sonnet`, or `opus`) for that correction. CI must verify the corrected head before a fresh independent review session runs again. The complete blocking finding list is included in the correction handoff without truncation. `minor` and `note` findings are durable review evidence but do not block approval.

The loop allows at most three review rounds. It escalates to the supervisor when the limit is reached, when the top-tier implementation is rejected, when correction produces no new head commit, or when CI does not verify a correction. Escalation preserves the blocking findings and locations. Rejected work never creates a replacement Task.

## Configuration

Native review uses the implementation configuration and these optional reviewer settings:

```sh
CODEX_REVIEWER_ACP_COMMAND=codex-acp
CODEX_REVIEWER_ACP_ARGS='[]'
CODEX_REVIEWER_ACP_ENV='OPENAI_API_KEY,CODEX_HOME'
OPENAI_API_KEY=... # pass-through only; store secrets outside the repository
```

`CODEX_REVIEWER_ACP_ARGS` is a JSON array of strings appended after the enforced `--sandbox=read-only` adapter flag. The session also requests Codex `read-only` sandboxing, `never` approval escalation, an ephemeral thread, and `model_reasoning_effort` medium for mid tier or high for top tier through ACP `_meta.codex`. `CODEX_REVIEWER_ACP_ENV` is a comma-separated allowlist of environment variables copied into the reviewer process. `PATH` and `HOME` are always provided. No new npm dependency is required.

## Evidence

Migration `db/015-independent-review.sql` creates `independent_review_runs`, keyed by `(jira_key, run)`. It records provider and tier independence, PR target, specification/acceptance/CI/change evidence, each review round, severity-graded findings, correction and verification results, and the final approval or supervisor escalation. Database constraints reject same-provider review and reviewer tiers below mid. The event writer cannot delete or truncate the table; readers receive SELECT-only access.

Read the evidence through:

```sh
curl -fsS http://127.0.0.1:3000/runs/DEMO-123/1/independent-review
```

The endpoint returns HTTP 404 until a native independent review record exists. Activity retries resume incomplete correction and CI verification work before dispatching the next fresh reviewer session. Simulated runs continue to simulate the lifecycle step because no real Claude Code PR exists to review.

For an existing local simulation database, apply `015-independent-review.sql` before starting the updated stack; fresh volumes run it automatically.
