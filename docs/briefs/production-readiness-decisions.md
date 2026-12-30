# Production readiness decisions

> The [integrated delivery roadmap](integrated-delivery-roadmap.md) extends the release criteria and publication plan below. Keep these decisions as the baseline for behavior unless the roadmap explicitly revises them.

Scope: [production readiness brief](canliya-hazirlik-brief.md), based on `35HaRRy/Project-Commander-Erwin` at `27cdd3a`. These decisions describe the target behavior.

## Release criteria

- Controlled pilot: complete Phases 1–3 plus F4 (confirm subscription disconnection) and F6 (recover from decision submission and rendering failures).
- General availability: complete all five phases.
- Phase order sets priority. Work may cross phase boundaries whenever its actual prerequisites are met. Only those prerequisites become GitHub blocking relationships.

## Project boundaries (B1, H1, H2)

Each Project selects one Issue Tracker and one exclusive GitHub repository. Different Projects can use different trackers concurrently. Isolate workspaces, credentials, budgets and provider policies by Project. Shared repositories and simultaneous intake from two trackers within one Project are outside this release.

## Single-provider warning (B2)

Follow [ADR-0013](../architecture/0013-single-provider-review.md) for Project consent, temporary outages and reviewer selection. The dashboard's **Add a model provider** action opens the relevant settings. Enforce the same rule in assignment validation, routing, review execution and stored review evidence.

## Operational controls (C3, H2)

Apply the four [glossary controls](../PC%20Erwin.md#2-glossary) globally or per Project. Persist holds across restarts. A Project cannot override a global hold. Global Resume preserves independent Project holds. Emergency Stop retains [ADR-0011](../architecture/0011-no-automatic-cancellation.md) cancellation and cleanup within its scope.

During any hold, keep webhooks and reconciliation running. Queue incoming Tasks with a visible reason without starting a Run or model call for them. On Resume, recheck eligibility, dependencies, priority, WIP, budget and quota before admitting queued work gradually.

Emergency Pause displays **Pausing** until every affected Run and child reaches a safe checkpoint, then **Paused**. Finish and save in-flight model calls, bring builds and tests to safe stopping points, and reconcile merges or deployments already submitted. Start no further model calls, merges or deployments while paused.

Resume supports bulk choices and per-Task overrides. Preserve historical spend in every case. Never restart cancelled Runs through Resume.

| Choice | Result |
| --- | --- |
| Resume from checkpoint (default) | Continue the same Run from its last safe checkpoint. |
| Restart from plan | Return to planning in the same Run. |
| Restart from beginning | Start a new Run for the Task. |
| Keep paused | Leave the selected work suspended. |

## Subagent execution and integration (A1, H2)

Keep Task WIP limits separate from concurrent subagent limits. Default to 3 active subagents per Task, 5 per Project and 10 globally. Expose all three limits in Settings. Queue eligible children until capacity is available at every level.

Each child works on an isolated branch. Integrate changes into one Task branch in deterministic dependency order. Test each integrated group before starting dependent children from that result. Verify and independently review the complete change before human approval and merge. Deliver one PR per Task; never open a delivery PR for partial scope.

- For integration conflicts, the Lead assigns a separate Implementer session. Allow at most two automated resolution attempts. Rerun affected tests and integration tests, and submit resolved code for fresh independent review. If unresolved, mark the Task Blocked and retain successful child outputs.
- When a child exhausts its retries, hold its dependants. Independent children may continue within budget. Preserve successful results and offer **Retry failed subtask**, **Replan affected subtasks**, **Restart entire Task** and **Cancel Task**.
- Record each redistribution of unused child allocations. Never exceed the approved parent budget without human approval.

## Task intake (A4, A5, A6, H1, H2)

For a ready Project, admit Ready Tasks from Jira or GitHub Issues automatically unless marked `disengaged`. No additional label is required by default. Settings may require a Project-specific trigger label. On initial connection, require operator approval before admitting the existing Ready backlog in bulk.

Assign Run 1 automatically for a first execution without a number. Allocate a new Run when a reopened Task returns to Ready. Webhooks and reconciliation must converge on the same Run. Route both through the scheduler and enforce WIP, dependency, budget and provider controls before starting work.

## Task closure and scope changes (A2, A3)

Only Done releases dependent Tasks. Require confirmed merge and completed closure for the current Run. A Task labelled `deploy` also requires successful deployment and smoke-test evidence. Pending deployment cannot satisfy this requirement.

| Outcome | Status |
| --- | --- |
| CI or review attempts exhausted; deployment needs intervention | Blocked |
| Rollback approval pending | Awaiting Human |
| Delivery rolled back or workflow ended unexpectedly without evidence | Failed |
| Human cancellation | Cancelled |

Report historical Done discrepancies before correcting them. Require operator approval per record or in bulk. Corrections must never start new Runs.

Ignore description edits that only change formatting, whitespace or line endings without changing meaning. For substantive edits, finish the current step safely, invalidate the plan and any affected PR approval, then replan from the latest description. Preserve unaffected work where safe. Recheck the description before merge.

## Budgets and provider capacity (B3, B4, B5)

Charge budgets at API-equivalent prices for both subscriptions and API calls. Display additional paid API expenditure separately. Prefer verified provider usage and cost, then actual tokens at the applicable model price, then local token estimates, then the full step reservation. Mark estimates and reconcile later evidence without charging twice.

Report conflicting Project and budget-account limits before migration. Let the operator choose which value to retain per Project. Thereafter Project Settings controls the defaults.

Offer these actions in the dashboard and Slack when a budget limit blocks work:

- **Increase by 25%** or **Custom amount**: apply the approved increase to this Task only, respecting parent ceilings.
- **Remind in 15 mins**: keep the Task blocked and remind the operator if still unresolved.
- **Wait for limit reset**: enable only for renewable limits (monthly Project or global budgets and provider quota windows). Show the next reset date, time and time zone in the option. Use the reported reset or calculate it from the applicable window, identifying estimates. For a fixed Task ceiling, disable the option and explain that Task budgets do not reset.
- **Replan within remaining budget** or **Cancel Task**.

Enforce [ADR-0009](../architecture/0009-budget-vs-provider-quota.md). When weekly consumption exceeds the elapsed share of the week plus the configured buffer, hold new starts pending an operator decision. Let running steps finish. Offer an eligible fallback, postponement of low-priority work, continuation past the pace threshold or stopping all new work. Continuing past pace still respects actual limits, the 20% interactive reserve and manual holds.

When subscription capacity runs out, offer waiting for reset, switching subscriptions, switching to paid API or pausing affected Tasks. Show estimated additional cost before explicit, Task-specific paid API consent. Never switch billing automatically.

Measure age from the last successful provider reading. Dashboard refresh does not renew it. Treat readings under 5 minutes as current, attempt refresh from 5 minutes, use local estimates with a warning from 15 minutes, and hold new work on that provider from 60 minutes if local usage cannot be measured reliably. Explicit provider limit errors override estimates. Other eligible providers remain available.

After quota reset, automatically reconsider waiting Tasks in priority order. Recheck budget, Project policy, WIP and holds. Preserve manual pauses.

## Identity and remote access (C1, C2, C6, C7, H2)

Allow only preauthorized users to sign in through GitHub OAuth or Google. Disable public registration. The Owner declined the emergency login proposed in C1. There is no terminal-issued login or local bypass. If both providers are unavailable, users cannot sign in again after their sessions expire.

Assign roles per Project. The same user can hold different roles in different Projects. Global Admins and Owners have access to every Project. Exclude unauthorized Projects from the dashboard, reports and API responses. Enforce permissions on the server and derive the audit actor from the verified identity.

| Role | Permissions in addition to the preceding role |
| --- | --- |
| Viewer | View the dashboard and reports for authorized Projects. |
| Operator | Recover Tasks, approve plans and PRs, and pause a Project. |
| Admin | Manage Projects, integrations, budgets, users and roles within scope. Global Admins can also issue a global Emergency Stop. |
| Owner | Grant the Owner role. |

Expire sessions after 60 minutes of inactivity or 12 hours total, whichever comes first. Use Secure, HttpOnly, SameSite cookies and session-bound CSRF protection. Require fresh authentication for critical configuration changes. Let users inspect and revoke their active sessions in Settings.

Verify Slack signatures, map Slack users to Erwin identities and check current Project permissions for each decision. Accept only the first valid answer across Slack and the dashboard for the same decision revision.

Serve `/dashboard/`, `/api/` and `/webhooks/` on one configurable HTTPS origin. Terminate TLS at a trusted reverse proxy with automatic certificate renewal. Keep PostgreSQL, Temporal and internal services private. Update the webhook-only deployment guidance before enabling remote access.

## Production operations (D1, D4, C5, H2)

Start with Docker Compose on Linux and one replica per service. Support moving services to separate hosts and scaling API and worker replicas. Run scheduled work through Temporal Schedules with idempotent effects, including Slack notifications.

Extend the [existing isolated build](../isolated-build.md). Run builds and tests on a dedicated Linux VM using rootless Docker, a fixed unprivileged sandbox identity and no host Docker socket exposed to workers or builds. Preserve worktree isolation, restricted egress and CPU, memory and process limits. Enforce disk limits and Project isolation. Clean temporary resources after completion while preserving evidence and work required for recovery.

Allow authorized administrators to add, replace and test integration credentials in Settings before saving. Require fresh authentication and audit changes without recording secret values. Never return saved secrets. Encrypt them with a master key kept outside the application database.

## Zero-cost backups and recovery (D3, H2)

For this release, prefer encrypted S3-compatible off-site storage only when the retained backups, requests and recovery traffic can stay free. Measure compressed backup size against the [retention policy](../backup-retention.md) and check available allowances before enabling uploads. If zero cost cannot be assured, keep encrypted backups on a dedicated volume on the same device. Never incur paid overage automatically or shorten retention to fit a free tier. Keep recovery keys separate from backups.

Show the active destination and warn when only local protection is available. Device loss can destroy both the service and its local backups. Keep failure and 26-hour stale-backup Slack alerts, monthly isolated restore rehearsals and the existing recovery targets. Distinguish a successful local backup from a failed remote copy.

The dashboard supports starting backups, viewing history, checking integrity and running isolated restore rehearsals. An authorized administrator performs live recovery through a tested terminal runbook.

## GitHub Issues and shared progress reporting (H1, A2, A3)

Use a GitHub App with access limited to selected repositories and automatically renewed short-lived installation tokens. Preserve one stable internal Task ID across repository renames and all Runs. Display the current tracker reference and Run number, for example `owner/repo#123 / Run 2` or `PROJ-123 / Run 2`. Preserve existing Jira history.

| Erwin status | GitHub label | Issue state |
| --- | --- | --- |
| Ready | `ready-for-agent` | Open |
| In Progress | `erwin:in-progress` | Open |
| Awaiting Human | `erwin:awaiting-human` | Open |
| Waiting | `erwin:waiting` | Open |
| Blocked | `erwin:blocked` | Open |
| Failed | `erwin:failed` | Open |
| Done | `erwin:done` | Closed |
| Cancelled | `erwin:cancelled` | Closed |

`ready-for-agent` expresses Ready itself. No additional opt-in label is required by default. Use native GitHub blocking relationships first. Parse the standard `Blocked by` section only when native dependencies are unsupported. Require confirmed Done for each blocker.

On both GitHub Issues and Jira, append a separate comment for every workflow step. Preserve earlier comments. A repeated delivery of the same event must not duplicate the comment. GitHub Issue comments do not execute commands; omit `/erwin` command handling.

Treat manual closure before the delivery and closure criteria are satisfied as a cancellation request. Stop active work safely, record incurred costs and mark the Task Cancelled. Reopening alone does not start work. Start a new Run when the reopened Task returns to Ready and passes admission checks.

## Settings ownership and Project lifecycle (H2)

Organize settings by the scope of each change. Preserve existing account and budget capabilities.

| Area | Scope |
| --- | --- |
| User Profile | Personal subscriptions, account connections and personal sessions. |
| Project Profile | Repository, Issue Tracker, Project budgets and quotas, agent assignments, provider policies, confidentiality, scheduling limits and Project access. |
| Apps | Backup and recovery, shared integrations, application defaults, global capacity and security controls. |

Projects inherit application defaults unless explicitly overridden. Show the effective value and its source. Overrides cannot relax global security policy or exceed system capacity.

### Project creation

Allow saving a draft at any step. Prefill eligible fields in steps 3–7 using applicable defaults and verified configuration. Leave ambiguous choices for review. Never prefill secrets, grant access or assume a check passed.

1. Enter the Project name and description.
2. Select its exclusive GitHub repository.
3. Select Jira or GitHub Issues.
4. Review model assignments and permitted providers.
5. Review budgets, WIP and subagent limits.
6. Review security and confidentiality.
7. Test connections and run readiness checks against the proposed settings.
8. Review the effective configuration and explicitly activate the Project.

### Changes and history

Show the affected Task count before critical changes. Enforce privacy changes and provider revocations before the next model call, budget reductions at the next budget check and WIP reductions at the next admission. Apply model preferences to new Runs. Change repository or Issue Tracker only when no active Runs remain.

Record each critical change with the verified actor, timestamp, affected Projects and previous and new nonsecret values. Allow authorized users to restore earlier settings through the same validation, confirmation and audit checks. Exclude secret values from history and require fresh entry when restoring credentials.

Support disabling, archiving and reactivating Projects. Stop new intake and let the operator choose whether active Runs finish or are cancelled. Preserve reports, costs and audit history. Exclude permanent Project deletion from this release.

## Personal subscriptions and inherited settings (H2, B5)

Each personal subscription belongs to a verified user. Offer **All my projects**, **Selected projects** (default, initially empty) and **No project access**. No Project may use a subscription without its owner's explicit grant. Project administrators see connection status without access to personal credentials.

A Project may prioritize authorized accounts from several users. When an account exhausts its quota, try the next eligible account within billing, access, privacy and review rules. Report consumption per account. Account switching does not satisfy a different-provider requirement.

Changes to Apps defaults propagate to inheriting Projects under the timing rules above. Preserve explicit overrides. Show **Inherited from Apps** or **Project override** and offer **Restore default**.

## GitHub publication

The [published breakdown](production-readiness-compact.md) uses one milestone per phase, English titles with brief codes, testable acceptance criteria, native blocking relationships and parent issues for split items. Only executable issues carry `ready-for-agent`.
