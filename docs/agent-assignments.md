# Resolve agent assignments

PC Erwin resolves the Planner, Implementer and Reviewer assignment at Run start. An assignment names the ACP agent, evaluated model and connected account alias. Credentials, adapter commands, workspace paths and account ids are not part of assignment configuration or API output.

## Defaults and inheritance

The built-in Stage 1 defaults are:

| Role | Agent | Model |
| --- | --- | --- |
| Planner | Claude Code | Opus |
| Implementer | Claude Code | Sonnet |
| Reviewer | Codex | `gpt-5.1-codex` |

A global active version replaces those defaults. Each project version replaces the prior override set for that project: roles present in it use the project value, and omitted roles inherit the global value or default. To return a role to inheritance, submit a new project version with that role omitted or set to `null`.

`GET /agent-assignments/effective?projectKey=<KEY>` returns the effective role values and whether each came from `default`, `global` or `project`. `POST /agent-assignments/preview` evaluates a proposed project override before it is submitted. A preview `overrides` object is also a complete override set.

## Executable decision table

Migration 014 seeds a decision catalog with the built-in role/agent/model rows PC Erwin knows how to execute. Planner rows may use Claude Code or Codex. Implementer rows currently use Claude Code and Reviewer rows use Codex: Claude reviewer sessions lack enforced read-only sandbox metadata, so a reverse pair is not executable and no Codex Implementer row can satisfy independent review. The catalog row is only a template until a subscription account for that agent is connected and validated. The executable decision table is the catalog crossed with connected accounts that have available state, verified ACP authentication, protocol v1 support, successful session creation evidence and verified session model selection. A row is offered for an account only when the account's validated ACP model inventory names that catalog model, so the table never advertises an assignment PC Erwin cannot apply.

`GET /agent-assignment-decision-table` returns:

- `catalog`: every built-in executable role/agent/model template;
- `assignments`: only rows backed by an executable connected account alias;
- `setupRequired` and `setup.missingDefaults`: the default roles that still need subscription setup.

On first startup, before subscriptions are connected, `setup.action` is `connect-subscription-accounts`. The API does not invent executable assignments for unconnected defaults. Once the required Claude Code and Codex subscriptions are connected, the default Planner, Implementer and Reviewer inherit the matching account aliases automatically. Operators can still submit their own selections, but only rows present in the executable decision table can be created or activated; other candidates return `422`.

## Validation

Validation rejects an activation when any role assignment is invalid. Preview and Run pinning report the same validation classes:

- project provider allowlist violations;
- free models selected for a confidential project;
- unavailable or missing connected account aliases;
- missing verified ACP authentication, protocol v1, session creation or session model-selection evidence;
- unevaluated models or models incompatible with the selected agent;
- role tier restrictions (the Reviewer is at least mid tier);
- a Reviewer whose model provider matches the actual Implementer provider;
- a candidate that is not backed by an executable decision-table row.

Review independence is checked against the effective Implementer model provider by default. A caller that knows routing selected a fallback provider can pass `implementerActualProvider` to the preview endpoint; the Reviewer must differ from that actual provider. Two accounts at the same provider therefore cannot satisfy independent review.

The model catalog endpoint `GET /agent-assignment-models` exposes the evaluated catalog used by validation. Unevaluated routing candidates remain visible with `evaluated: false` so they cannot be activated accidentally.

## Approval and activation

Assignment changes are immutable versions. Create one with `POST /agent-assignment-changes`, including the GitHub pull request through which the routing change is reviewed:

```json
{
  "actor": "operator@example.test",
  "scopeType": "project",
  "projectKey": "PILOT",
  "project": {
    "confidential": false,
    "permittedProviders": ["anthropic", "openai"]
  },
  "assignments": {
    "implementer": {
      "agent": "claude-code",
      "model": "Opus",
      "accountAlias": "claude@example.test"
    }
  },
  "pullRequest": {
    "url": "https://github.com/35HaRRy/Project-Commander-Erwin/pull/123",
    "number": 123
  }
}
```

Project-scoped changes carry the project confidentiality and provider allowlist supplied with the change, so preview and activation validate the same policy context. A global candidate is validated both by itself and against every active project override, so a global reviewer change cannot silently break a project's cross-provider review. The change starts as `pending-approval`; candidates that are invalid or outside the executable decision table are rejected at creation with `422`.

Change creation returns an `approvalArtifact` with a deterministic repository `path`, exact JSON `content`, and an `approvalMarker` such as `agent-assignment-sha256:<digest>`. Commit that exact JSON at the returned path in the pull request before requesting review; it is a canonical, human-reviewable fingerprint of the version id, scope, project policy and assignments. After a human approves the pull request, record that approval with `POST /agent-assignment-changes/<versionId>/activate`. Activation requires the approver GitHub login, approval time and exactly the pull request evidence submitted with the change; mismatched evidence returns `409`. PC Erwin verifies the claim against the GitHub API instead of trusting the request: the pull request must belong to the configured approval repository, the artifact must exist in the reviewed head commit and contain the required marker, the review must be an `APPROVED` review by that login, must target the current pull request head commit, must not be self-approval by the pull request author, and its `submitted_at` timestamp must match `approvedAt`. Because the artifact is commit content rather than editable pull-request body text, later body edits cannot rebind an approval to different assignments. The verified review id, repository, head SHA, artifact path, change marker and timestamp are stored in the pull request evidence. Verification failures and invalid versions return `422` and are not activated.

Production deployments configure `AGENT_ASSIGNMENT_GITHUB_TOKEN` (or `GH_TOKEN`/`GITHUB_TOKEN`), `AGENT_ASSIGNMENT_GITHUB_REPOSITORY` (or `GITHUB_REPOSITORY`) and optionally `AGENT_ASSIGNMENT_GITHUB_API_URL`. If no token or approval repository is configured, activation fails closed. The local Compose simulation uses `test/fixtures/fake-github-api.mjs` as a deterministic GitHub API seam; set the real API URL, repository and token for real repositories.

Activating a version records the operator who activated it and supersedes the previous active version for the same scope atomically. Activation validation and activation are serialized in one database transaction, so overlapping global and project approvals cannot both validate against stale routing state.

Use account aliases only. Assignment APIs do not accept or return account ids, credential-store paths, adapter commands or credential material.

## Run pinning

When a simulated or Jira Run actually starts, PC Erwin resolves the active assignments once and writes one pin per role to `run_agent_assignment_pins`. The pin contains the effective agent, model, account alias, source, source version and validation result. If validation fails, no pin is written and the Run fails before intake instead of executing with an unexecutable assignment. `GET /runs/<JIRA-KEY>/<RUN>/agent-assignments` returns it once the Run starts. Because admission-time rejections and duplicate submissions do not create new pins, the endpoint describes the settings that were active when that Run started rather than the settings at a later duplicate request.

Pins are immutable. Activating another assignment version affects only Runs started afterwards; a running session keeps the settings pinned when its Run started. Pinning also records `run_subscription_account_references` for each connected account alias, so removing a pinned account preserves the disconnected account evidence instead of deleting it.

## Execution

Planner, Implementer, CI-correction and independent-review execution resolve the pin at activity time. The selected subscription account supplies its operator-approved provider adapter command, arguments and isolated credential-store home; the worker constructs a provider-scoped child environment instead of using ambient account state. The pinned model is sent as an ACP initial session config option only when the agent advertises `sessionCapabilities.options`; otherwise PC Erwin calls `session/set_config_option` before prompting. When validation evidence exposes a canonical Claude model id for a family assignment (for example `claude-opus-4-6` for `Opus`), execution selects that concrete advertised value rather than sending the family name to a canonical-only account. The returned session configuration must confirm the selected model exactly for Codex, or the canonical Claude family spelling for Claude Code. Independent review records the pinned Implementer and Reviewer agents as the actual provider pair and keeps its read-only sandbox controls.

Execution fails closed when the pin is absent, the pinned account was disconnected or lost validated capability evidence, the account provider does not match the pin, the row is absent from the executable decision table, or the agent cannot select/confirm the pinned model. It does not silently fall back to another account, provider, model or ambient adapter configuration. Infrastructure errors can still retry through Temporal; semantic assignment mismatches are non-retryable.

Compose applies migration 014 automatically through the `migrate` service. Drain or terminate native Runs started before assignment pinning existed before deploying this version: those histories have no pinned account evidence, and the execution activities intentionally fail closed instead of silently returning to ambient adapter settings.

## Project model policy

A Project's confidentiality and permitted providers come from its registration (`project_lifecycle.settings`) and its active assignment version. When both exist, the stricter value applies. The policy is pinned when a Run is admitted and checked again before every model prompt, including retries, corrections and fallbacks. A later change can tighten a running Run but never loosens it.

Model calls are refused when the policy is missing, when no provider is permitted, and when a confidential Project would use a free model. Native Runs fail at intake without a policy. Register a Project before upgrading if its Runs have no stored policy.
