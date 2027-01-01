# Independent review

The `independent-review` lifecycle step is mandatory after CI verification for a native implementation PR. It starts a fresh reviewer ACP session against the implementation worktree using the Run's pinned Reviewer agent, model and account. The executable pair is a Codex reviewer for a Claude Code implementation. Reverse Claude reviewer assignments are not executable because Claude Code has no equivalent enforced ACP read-only sandbox metadata; the decision table excludes them and execution fails closed if one is pinned by corrupt or legacy data. That session is read-only: Codex sandboxing is requested explicitly, the client advertises no write-file or terminal capability, and every permission request is denied. The reviewer evaluates the change against the approved specification, acceptance criteria, current CI verification evidence, and the reviewed pull-request base-to-head diff for the PR's current target branch. The host fetches the PR head before and after the review; a mismatch fails the review rather than approving stale code. Provider independence is enforced from the pinned Implementer and Reviewer pair in the workflow evidence, and the project provider allowlist must permit the pinned reviewer provider before any code or diff evidence is sent to it.

## Tiers and severity

The reviewer uses at least the mid tier. Risk-labelled, security-sensitive work uses the top tier; if the Run's pinned reviewer decision-table row is below top tier, independent review fails closed instead of approving with an insufficient reviewer. Every finding must include:

- `severity`: `critical`, `major`, `minor`, or `note`
- `location.path` and optionally `location.line`
- `detail` explaining the defect

`critical` and `major` findings block approval. They are returned to the pinned implementation agent in the same Run, on the same branch and PR, with a handoff containing every blocking location and severity. The recorded correction tier is one level higher than the implementation that produced the rejected approach; the implementer receives the corresponding higher effort while keeping its pinned model. CI must verify the corrected head before a fresh independent review session runs again. The complete blocking finding list is included in the correction handoff without truncation. `minor` and `note` findings are durable review evidence but do not block approval.

The loop allows at most three review rounds. It escalates to the supervisor when the limit is reached, when the top-tier implementation is rejected, when correction produces no new head commit, or when CI does not verify a correction. Escalation preserves the blocking findings and locations. Rejected work never creates a replacement Task.

## Needs Discussion

Unresolved reviewer questions are not approvals, even if every finding has minor or note severity. The immutable v1 reviewer output keeps the existing `summary` and `findings` keys: `summary` begins with the exact `NEEDS_DISCUSSION:` marker followed by the question. The host derives the typed `needs-discussion` outcome and records it and every finding/location in the review round. The Run holds merge.

The shared #147 decision queue offers **Clarify and correct** (the existing text-answer `grill` action) or **Reject**, never a direct approval. The request and answer bind to the exact execution, reviewed SHA and review round. The host checks the current PR head before accepting the answer and checks the durable decision, verification and review standards again before correction. Stale answers cannot authorize a correction. If the PR changed externally while the question was pending, the operator must resolve the stale Run through the existing recovery controls; the old answer is not carried to the changed head.

A clarification is evidence for the existing scoped Implementer, not a new permission, model selection or scope override. It returns work to the same branch, PR and Run; a correction must produce a new head and pass CI, followed by an independent fresh Reviewer session and the usual PR approval. The existing review-round limit, blocking severity rules, top-tier rejection boundary, budget, step-control and provider/role authorization gates still apply. A rejection stops the review path and preserves the answered discussion. No replacement Task is created. The dashboard and review evidence endpoint retain historical discussion rounds, findings and whether the question was answered.

## Configuration

Native review uses the implementation configuration as its enablement and workspace carrier. The Reviewer adapter command, account environment and model come from the Run pin; these static settings only enable the native reviewer path and supply platform sandbox flags:

```sh
CODEX_REVIEWER_ACP_COMMAND=codex-acp # enables the native reviewer path
CODEX_REVIEWER_ACP_ARGS='[]'         # extra Codex adapter flags; --sandbox=read-only is always prepended
```

For a Codex reviewer, the session requests Codex `read-only` sandboxing, `never` approval escalation, an ephemeral thread, and `model_reasoning_effort` medium for mid tier or high for top tier through ACP `_meta.codex`. The pinned model is selected through the ACP model config option before prompting. `PATH` and `HOME` are provided through the pinned account's provider-scoped child environment. No new npm dependency is required.

## Evidence

Migration `db/015-independent-review.sql` creates `independent_review_runs`, keyed by `(jira_key, run)`. It records provider and tier independence, PR target, specification/acceptance/CI/change evidence, each review round, severity-graded findings, correction and verification results, and the final approval or supervisor escalation. Database constraints reject same-provider review and reviewer tiers below mid. The event writer cannot delete or truncate the table; readers receive SELECT-only access.

Read the evidence through:

```sh
curl -fsS http://127.0.0.1:3000/runs/DEMO-123/1/independent-review
```

The endpoint returns HTTP 404 until a native independent review record exists. Activity retries resume incomplete correction and CI verification work before dispatching the next fresh reviewer session. Simulated runs continue to simulate the lifecycle step because no real Claude Code PR exists to review.

Compose applies `015-independent-review.sql` automatically through the `migrate` service.

## Review without a second provider

When no separate provider can review, the Run is held and the supervisor is told in Slack. A Project admin can connect or restore a provider, or select **Continue** in *Settings > Agents & Subscriptions > Role assignments*. The same card revokes the consent and shows its history. [ADR-0013](architecture/0013-single-provider-review.md) defines the rules.

| Endpoint | Role | Effect |
| --- | --- | --- |
| `GET /agent-assignments/review-consent/{projectKey}` | viewer | Current reviewer, holds and consent history |
| `POST /agent-assignments/review-consent/{projectKey}` | admin, fresh sign-in | Continue |
| `DELETE /agent-assignments/review-consent/{projectKey}` | admin, fresh sign-in | Revoke |

Continue resumes held Runs at once. A restored provider is found by a check that runs at most every 15 minutes.

### Held Runs admitted before a provider policy expansion

The admitted Run policy remains pinned; widening the Project policy does not grant that
Run access to the newly permitted provider. A Project-wide Continue cannot override
the pinned policy or be granted when a separate reviewer is now available to the Project.
If an older Run remains held after the next policy re-evaluation, cancel it and start a
new Run under the expanded policy. For Jira-backed work, cancel the old Run first to
release its scheduler slot, advance the Jira Run number and return the issue to Ready.
For other paused Runs, Emergency controls offers Restart from beginning to create the
next Run. Restart from plan is not a way to widen the admitted policy.
