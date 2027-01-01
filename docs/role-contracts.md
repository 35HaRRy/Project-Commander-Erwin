# Portable role contracts (v1.0.0)

The deterministic Lead owns dispatch. The contract registry in
`src/role-contract.ts` is versioned, immutable and JSON-serializable. It contains
the role identity, model/provider constraint, input/output schema identifiers and
shape, delegated tool allowlist and write scope, nesting policy, budget and stop
limits, and the acceptance checks required before accepting a role's work. The
existing detailed domain validators remain the executable schema refinements;
the portable schema is not a replacement for them.

## Pinning and authorization

Run admission writes `roleContractVersion` into the existing append-only
`run_agent_assignment_pins.assignment` JSON document, beside (not instead of)
the model/account assignment. The Run pins API exposes the version. Existing
pre-contract assignment pins without the field resolve to the original
`1.0.0` baseline; future registry releases must retain that definition, not
reinterpret old Runs as the latest version. An explicit unknown version is
rejected. Portable serialized definitions must exactly match the released
registry snapshot; a modified tool list, schema, acceptance check or stop policy
is rejected even if it carries a known version. The configured risk Test writer inherits the registry version from
the Run's Planner pin; its v1 model is the Sonnet family, which must be advertised
and confirmed by the adapter before prompting.

Before native dispatch, the Lead checks the pinned role/version, evaluated
model/tier, current Project model policy, connected account, billing consent,
verified executable adapter and active existing step budget reservation. A
new-versioned Run without a reservation cannot start a model session. Explicit
later-gate verification/review/reapproval may use the currently active human
approval or merge reservation, but never a settled step or another Run. The
model authorization and reservation are rechecked before prompts. The accepted
Reviewer candidate may change under the existing independent-review rules, but
the role definition does not change. All Implementer correction paths, including
a human rejection, use its pinned account/model.

Project assignments may select only permitted agent/model/account fields. They
cannot override the role tools, write scope, nesting or budgets. Project
instructions and model output are not authorization.

## Effective boundaries

| Role | Read | Write | Acceptance gate |
| --- | --- | --- | --- |
| Planner | Project code | Exactly the four `specs/<JIRA-KEY>/` plan artifacts; staged by host and materialized only from validated plan | Valid plan output, acyclic declared subtask graph, standards and required file coverage |
| Implementer | Workspace | Exact validated plan intended files, no shared memory or git metadata | Scope verification, red/green TDD checkpoints and dependency approval |
| Reviewer | Read-only review workspace | None | Valid findings, unchanged workspace and reviewed head, current review authorization |
| Test writer | Pre-implementation workspace | Validated `test/acceptance/<JIRA-KEY>/` files staged by host | Valid test catalog and failing acceptance-test evidence before implementation |

The ACP host exposes only the role's fixed filesystem RPCs and a
permission-denial control method. It does not expose a terminal or MCP servers.
All native provider sessions are configured read-only
(Claude's restricted Read/Glob/Grep tool set, no Project setting source; Codex's
read-only sandbox, no approval, no web search, and multi-agent disabled). The Lead itself
materializes the validated plan artifacts; Implementer and Test Writer writes are serviced by the scoped host handlers. Native agent spawning/nesting is
disabled; only the Lead can schedule child work. Provider/Project tool overrides
cannot expand these permissions. The trusted adapter allowlist and existing
scope/evidence checks remain in place; this does not claim to isolate an
arbitrary malicious executable from the operating system.

`getRoleContract`, `validateRoleLaunch`, `roleAllowsAction`,
`roleClientCapabilities` and `RoleSessionGuard` are the reusable boundary for
#138 (Lead-controlled isolated child dispatch) and #174 (additional
Read/Write/Exec/Fetch permission precedence). Child allocation/concurrency,
workspace OS isolation, human tool decisions and provider cost-accounting
changes remain their respective issues. The v1 role's maximum agent-controlled
nesting depth is zero, not a limit on Lead-owned child workflows.

## Limits, rejection and audit

Each ACP session has bounded prompts (one for Planner/Reviewer/Test writer,
two for Implementer), host tool requests, output characters, reported context
tokens, and prompt time. An unknown or unsuccessful stop reason rejects the
result rather than accepting partial JSON or a partial implementation. A
reported cumulative USD cost exceeding the valid step reservation rejects the
session. Missing provider cost/usage samples are not treated as invented
charges. The Lead's existing hierarchical budget ledger, reservations,
bounded step/review retries and settlement remain authoritative across a Run;
role sample limits are not additional billable usage.

Unknown versions, invalid launch/input, denied tools, exhausted role/session
limits and invalid output have stable reason codes. A failed session cannot
deliver its output. Output-schema failures record a sanitized reason instead
of the rejected provider payload. Existing activity outcome and escalation
paths handle rejected dispatches. A deterministic role rejection is not an
automatically retryable infrastructure fault, including Reviewer and Test
writer dispatch.

The #175 telemetry envelope adds the pinned `erwin.role.version` on role ACP
and linked Claude native events, and records `lead.role.validated` and
`lead.role.rejected` with an enumerated `erwin.role.reason`. Existing
Run/Project/Task reference (and Task ID when actually available), Temporal
workflow/execution, step and attempt identifiers are retained. Session/request
durations and cumulative usage samples remain non-additive; the existing
settlement event is the cost authority. Collector failure is non-blocking.
No prompts, model replies, tool arguments, credentials or rejected schema
payloads are exported.

## Verification

`npm run test:role-contract` tests versioned pin/budget dispatch, native
read-only metadata, denied direct write/terminal/nesting attempts, malformed
input/output, stop/token/cost/prompt/tool bounds, and versioned telemetry under
collector failure with synthetic ACP processes. Existing Planner, Reviewer,
Test writer, native implementation, correction, account/adapter, and historical
replay tests remain applicable. The role boundary is tested with real ACP
protocol subprocesses but **not** a paid or live model session.

## Host tool permission policy (#174)

An operator may configure the **worker** (not the agent or a Task prompt) with
`PC_ERWIN_TOOL_PERMISSION_RULES`, a JSON array of rules:

```json
[
  {"action":"Read","target":"docs/**","effect":"allow"},
  {"action":"Write","target":"src/**","effect":"ask","role":"implementer"},
  {"action":"Read","target":"private/**","effect":"deny"},
  {"action":"Read","target":"docs/internal/**","effect":"ask","projectKey":"PILOT"}
]
```

Each rule has action `Read`, `Write`, `Exec` or `Fetch`, a case-sensitive
workspace-relative glob (wildcards include dot-prefixed path segments), effect `deny`, `ask` or `allow`, and optional
role and Project filters. Invalid configuration fails closed. Rules are
combined, not chosen by order: matching deny wins, then ask, then allow.
No matching rule preserves the existing mediated filesystem boundary.
Global rules are not overridden by Project allow rules. This does **not**
expand immutable role capabilities: current roles cannot Exec or Fetch;
unknown actions and unmediated native permission requests never gain access.
Already enforced write scopes, protected metadata/credential paths and
symlink/path checks still apply. In particular, an untrusted adapter's
`session/request_permission` metadata cannot authorize native tool execution;
only the host-mediated filesystem RPC has a verifiable scope and target.
No persistent `allow_always` choice is returned. These checks are not a
replacement for OS isolation of a native executable (#120/#177).

An eligible ask pauses the live ACP operation and appears on the existing
authenticated dashboard decision queue. A one-off revision contains a fresh
nonce plus the request's session, RPC identity, role and exact parameters;
the stored decision is bound to that revision, Task, Run and Temporal
execution. Only the existing authorized #147 decision route may record the
first approve/reject; the worker consumes approval once. The user sees the
operation's role and scoped target, not file contents, raw ACP metadata or
credentials. A missing/closed/stale lease cannot authorize anything. The
worker renews the pending lease every 250 ms (5-second loss fence), for at
most 90 seconds or the remaining live prompt lifetime. Worker loss,
cancellation, expired consent, premature prompt completion and rejection
fail closed. Account, billing or Project authorization is rechecked after consent; a failed check terminates the pending prompt without accepting adapter output. A new request/restarted session must ask again, even if the
provider reuses its request ID. Rejection is a permanent role policy error,
not an account interruption, provider fallback or transient retry. Existing
model-call reservations and settlement remain authoritative.

Without a configured rule set ordinary scoped mediated role behavior is retained; the global protected-path floor is still applied independently.
Configured rule precedence and one-off consent apply at host RPC entry
points; provider-native operations outside ACP mediation are not made safe
by these rules. Real provider adapter compliance and OS enforcement remain separate from the host RPC boundary. See the #177 workspace protection controls and limitations in [isolated-build.md](isolated-build.md).
