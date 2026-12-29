# Production readiness: proposed GitHub issues

Superseded by the [published breakdown](production-readiness-compact.md). Do not publish this draft.

Target: `35HaRRy/Project-Commander-Erwin`. Draft for approval; numbers are local review references. Codes trace back to the [brief](canliya-hazirlik-brief.md). The [approved decisions](production-readiness-decisions.md) define the behavior to preserve.

Each row is an executable issue. `—` means work can start immediately. Blockers use issue codes, including across phases. Phase order sets priority. A split code gets one tracking parent, listed under its milestone. Parents do not dispatch work. Each executable issue gets `ready-for-agent`, its priority and acceptance checks for the stated outcome and failure cases. Test against the real integration boundary where applicable.

Proposed priorities: K → `priority:critical`, Y → `priority:high`, new H scope → `priority:high`. The controlled pilot requires Phases 1–3 plus F4 and F6. General availability requires all five phases.

## Phase 1 — Correctness, isolation and operational safety

Parents: **[E1] Restore reliable master CI**, **[A2] Require evidence for Task closure**, **[B1] Isolate Project repositories**, **[B2] Enforce provider policy**, **[C5] Harden isolated builds**, **[D1] Separate production deployment**, **[C3] Control intake and active Runs**.

| No. | Title | Blocked by | What it delivers |
|---:|---|---|---|
| 1 | [E1.1] Recover intake after a database disconnect | — | Reproduce the failed request, recover safely and prove exactly one durable acceptance before acknowledging it. |
| 2 | [E1.2] Stabilize report checks and verify required CI | — | Remove the report timeout's root cause, reproduce reliable runs without retries and verify master requires green CI. |
| 3 | [A2.1] Reconcile Jira from verified Run outcomes | — | Require merge and closure evidence. Block exhausted CI or review loops, fail unexplained endings and flag unavailable Jira transitions. |
| 4 | [A2.2] Gate deployed Tasks on smoke-test evidence | A2.1 | Keep pending deployments out of Done. Report deployment evidence, rollback requests and failed delivery after rollback. |
| 5 | [A2.3] Repair historical false completions | A2.2 | Preview discrepancies, approve individual or bulk corrections and prove that repair never starts a Run. |
| 6 | [B1.1] Reject mismatched repository access | — | Refuse an ambiguous or mismatched Project before checkout or GitHub writes. Reject duplicate repository ownership. |
| 7 | [B1.2] Deliver changes into each Project's repository | B1.1 | Run two Projects with separate workspaces and credentials through implementation, CI, review and merge without cross-access. |
| 8 | [B2.1] Enforce Project policy on every model call | — | Capture policy at admission and enforce current restrictions on every role and fallback. Deny missing or empty permissions and confidential use of free models. |
| 9 | [B2.2] Authorize single-provider review exceptions | B2.1, C1.2 | Hold affected starts, notify via dashboard and Slack, and support adding a provider or recording scoped consent. Enforce ADR-0013 through review and persistence. |
| 10 | [C4] Restrict subscription adapter execution | — | Accept only server-approved binaries, arguments and directories. Reject client-controlled execution paths before starting a process. |
| 11 | [C5.1] Run builds with a fixed unprivileged identity | — | Verify non-root builds can write their own workspace while existing network and resource restrictions remain effective. |
| 12 | [C5.2] Isolate builds on a rootless Linux VM | C5.1 | Remove worker access to the host socket, enforce workspace disk limits and clean temporary resources without losing retry evidence. |
| 13 | [D1.1] Separate production and test installations | — | Boot production without stubs or default passwords, require secrets and restart PostgreSQL and production Temporal safely. Keep test Compose and CI working. |
| 14 | [D1.2] Rotate credentials and restrict maintenance privileges | — | Upgrade existing databases through tracked migrations. Verify fresh installs and restarts without owner privileges or repeated schema changes. |
| 15 | [D5] Disable simulated data in production | — | Exclude fixtures from production bundles, reject simulated writes and retain explicit opt-in for test environments. |
| 16 | [C3.1] Pause and resume intake by scope | — | Persist global and Project holds, keep receiving events, show queued reasons and resume gradually without clearing independent holds. |
| 17 | [C3.2] Stop active work and prevent automatic restart | C3.1 | Confirm Emergency Stop, cancel and clean up affected Runs, and keep them cancelled after Resume. |
| 18 | [C3.3] Pause active Runs at safe checkpoints | C3.1, E2 | Distinguish Pausing from Paused, preserve in-flight results and prevent new calls, merges and deployments across parent and child workflows. |
| 19 | [C3.4] Resume paused work in bulk or individually | C3.3, A3.1 | Continue by default, restart planning, start a fresh Run or keep work paused. Preserve spend and exclude cancelled Runs. |

## Phase 2 — Workflows, budgets and reliability

Parents: **[A3] Recover and replan Jira Runs**, **[A4] Schedule real Tasks**, **[A1] Deliver subagent work through one PR**, **[B3] Account for real usage**, **[B5] Apply quota decisions to execution**.

| No. | Title | Blocked by | What it delivers |
|---:|---|---|---|
| 20 | [E2] Replay historical workflows in CI | — | Replay captured legacy Lead v1, v2 and Jira histories at key waits. Detect incompatible changes before merge and version new behavior. |
| 21 | [A3.1] Route recovery to the active Jira Run | E2 | Continue, restart planning or cancel at real checkpoints. Reject stale commands, surface missed signals and remind waiting users. |
| 22 | [A3.2] Replan rejected or materially changed work | A3.1 | Use rejection reasons and updated descriptions, preserve safe outputs, invalidate stale approvals and recheck scope before merge. Ignore formatting-only edits. |
| 23 | [A4.1] Schedule Jira intake exactly once | E2 | Webhooks and reconciliation share a durable queue. Respect global and Project WIP, priority, age and intake holds before dispatch. |
| 24 | [A4.2] Enforce dependencies and planned write conflicts | A4.1, A2.2 | Release dependants only after verified Done. Serialize conflicting files and modules after planning while unrelated work advances. |
| 25 | [A1.1] Execute real child changes under isolation | E2, B1.2, B2.1, C5.1 | Run an isolated child against a real checkout and collect branch, test and risk-review evidence. Keep unfinished delivery paths disabled. |
| 26 | [A1.2] Limit parallel children across Runs | — | Enforce configurable Task, Project and global child limits of 3, 5 and 10 separately from Task WIP. Queue excess children safely. |
| 27 | [A1.3] Integrate dependent child branches | A1.1 | Integrate in deterministic order and test each group before dependent children start from the integrated result. |
| 28 | [A1.4] Recover failed children and integration conflicts | A1.3, A3.1 | Preserve successful siblings, retry or replan affected work, allow full restart or cancellation and block after two conflict-resolution attempts. Retest and review resolutions. |
| 29 | [A1.5] Redistribute unused child budgets | A1.1, B3.1 | Audit transfers, preserve the parent ceiling and charge each child's actual usage once, including retries. |
| 30 | [A1.6] Deliver one verified subagent PR | A1.2, A1.4, A1.5 | Enable real Jira execution for all ADR-0005 triggers. Prevent partial PRs, require full verification, independent review and human approval, and verify pause handling. |
| 31 | [B3.1] Settle model steps from usage evidence | — | Measure each role at API-equivalent prices. Fall back through token measurements to full reservation and replace estimates without double charging. |
| 32 | [B3.2] Separate subscription value from API expense | B3.1 | Display equivalent cost, additional paid charges and estimated amounts separately in budgets and Run reports. |
| 33 | [B3.3] Resolve budget holds from the dashboard or Slack | B3.1, A3.1, C7.1 | Offer 25% or custom increases, a 15-minute reminder, reset time, replanning and cancellation. Disable reset for fixed Task ceilings and enforce parent ceilings. |
| 34 | [B4] Reconcile Project limits with budget accounts | — | Preview existing differences, retain operator-selected limits and synchronize future Project changes without losing spend or reservations. |
| 35 | [B5.1] Measure provider capacity and reading age | — | Capture quota headers and hard limits. Apply 5/15/60-minute rules using actual reading time, local estimates and affected-provider holds. |
| 36 | [B5.2] Enforce quota and weekly pace decisions | B5.1, B2.1, A4.1 | Check capacity after budget approval, honor all four pace decisions and the interactive reserve, and recheck waiting work after reset without overriding pauses. |
| 37 | [B5.3] Approve billing changes for one Task | B5.2, C1.2 | Offer wait, authorized subscription fallback, pause or paid API after showing estimated extra cost. Require explicit Task consent and recheck reviewer eligibility. |
| 38 | [D2] Keep health checks and database pools bounded | — | Separate lightweight liveness from readiness, limit every pool and verify timeouts under load without interrupting long exports. |
| 39 | [D4] Run scheduled jobs once across replicas | — | Move scheduler and stuck-work scans to Temporal Schedules. Reserve notifications before delivery and test replica overlap and restart recovery. |

## Phase 3 — Remote access, recovery and release assurance

Parents: **[C1] Authenticate and authorize access**, **[C2] Serve the dashboard securely**, **[C7] Resolve human decisions across channels**, **[D3] Recover from encrypted backups**, **[E3] Strengthen CI coverage**.

| No. | Title | Blocked by | What it delivers |
|---:|---|---|---|
| 40 | [C1.1] Sign in preauthorized users through GitHub or Google | — | Enforce verified identities, 60-minute idle and 12-hour absolute expiry, session revocation and reauthentication. Exclude public signup and emergency bypass. |
| 41 | [C1.2] Enforce Project roles and trusted actors | C1.1 | Apply Viewer, Operator, Admin and Owner permissions to reads, actions and reports. Hide unauthorized Projects and reject forged actors and privilege escalation. |
| 42 | [C1.3] Authenticate service clients and maintenance | — | Scope service tokens, compare secrets safely and migrate automation, CLI, n8n and tests without exposing browser credentials. |
| 43 | [C2.1] Protect browser mutations across replicas | C1.1 | Validate the trusted proxy and origin, reject missing browser origins and enforce session-bound CSRF while preserving signed webhooks and service clients. |
| 44 | [C2.2] Publish secure dashboard and evidence links | C2.1, C1.2, C1.3, C6, D1.1, D5 | Serve one configurable HTTPS origin with certificate renewal, private internal services and authenticated Task links from Jira and Slack. |
| 45 | [C6] Harden HTTP and webhook boundaries | — | Reject unsigned production Jira edits, enforce security headers and test endpoint-specific rate limits against legitimate webhook bursts. |
| 46 | [C7.1] Settle each human decision once | C1.2 | Verify Slack signatures and linked identities, recheck permissions and accept only the first valid answer for the current revision across both channels. |
| 47 | [C7.2] Complete the dashboard approval queue | C7.1, B3.3 | Show all six gates, prioritize rollback and accept missing-information text, dependency decisions and budget actions during Slack outages. |
| 48 | [D3.1] Stream and restore encrypted backups locally | — | Export with bounded memory, preserve legacy JSON restores and retention, verify integrity and keep recovery keys separate. |
| 49 | [D3.2] Use off-site storage only within free limits | D3.1 | Check retained size, requests and recovery traffic. Fall back to the same device without paid overage. Show destination and alert on failure or 26-hour staleness. |
| 50 | [D3.3] Rehearse recovery and verify the live runbook | D3.1 | Verify monthly isolated restores and exercise the administrator recovery procedure against recovery targets without overwriting production. |
| 51 | [A5] Start one new Run after reopening | A4.1 | Write the allocated number back on return to Ready. Prevent stale reconciliation and duplicate execution after retries. |
| 52 | [A6] Admit Tasks missing an initial Run number | A4.1 | Assign Run 1 safely, respect exclusions and optional labels, and require approval before admitting an existing Ready backlog in bulk. |
| 53 | [E3.1] Build once and scan the release in CI | — | Share build outputs across parallel jobs, scan secrets and fail on high or critical dependency findings. |
| 54 | [E3.2] Exercise real recovery and authorization contracts | A3.2, C1.2, C1.3, C2.1 | Verify Jira recovery and edit signals and enumerate protected routes for missing or forbidden credentials, including cross-Project access. |

## Phase 4 — Dashboard safety, navigation and accessibility

Parent: **[F6] Recover dashboard decisions and rendering**. Both F6 children and F4 are required for the controlled pilot.

| No. | Title | Blocked by | What it delivers |
|---:|---|---|---|
| 55 | [F6.1] Recover interrupted dashboard decisions | C2.1 | Clear failed token requests and retry a stale CSRF token once without duplicating a mutation or bypassing a genuine permission denial. |
| 56 | [F6.2] Recover from dashboard rendering errors | — | Isolate page failures, offer safe recovery and keep unexpected render errors from blanking the application. |
| 57 | [F4] Confirm subscription disconnection | — | Show affected pinned Run counts, permit cancellation and require confirmation before disconnecting. |
| 58 | [F2] Restore readable metrics, notices and evidence | — | Cover missing KPI, notice, key-value, plan and budget badge styles with visual regressions for long content. |
| 59 | [F1] Restore the budget page landmark and spacing | — | Keep consistent main content spacing and one main landmark in loading, error and normal states. |
| 60 | [F3] Show the verified operator clearly on mobile | C1.1 | Show long session identities without clipping and keep navigation from obscuring small screens. |
| 61 | [F5] Invalidate stale assignment previews | — | Editing a validated assignment clears the success state and disables submission until the new draft passes. |
| 62 | [F7] Preserve navigation state and handle unknown routes | — | Support links, keyboard focus, modified clicks, history and shareable filters. Normalize the dashboard root and show an explicit 404 with a return link. |
| 63 | [F8] Unify Project selection and background refresh | C1.2 | Use the authorized Project list and verified actor everywhere. Preserve data on refresh failures, remove duplicate actions and link Active WIP to active work. |
| 64 | [G1] Restore keyboard focus on Project selection | — | Show a visible focus indicator around the active Project control during keyboard navigation. |
| 65 | [G2] Expose interactive health segments to assistive technology | — | Present named groups and individually operable buttons and verify their accessibility tree. |
| 66 | [G3] Provide keyboard-accessible tabs across four pages | — | Associate tabs and panels, support arrow keys and roving focus, and announce the active tab's refresh action. |

## Phase 5 — GitHub Issues and scoped settings

Parents: **[H1] Deliver Tasks from GitHub Issues**, **[H2] Manage User Profile, Project Profile and Apps settings**.

| No. | Title | Blocked by | What it delivers |
|---:|---|---|---|
| 67 | [H1.1] Preserve Jira Runs under stable Task identities | — | Add source-independent identities alongside existing keys and prove old links, history and Run deduplication survive the migration. |
| 68 | [H1.2] Route Jira through the shared Issue Tracker contract | H1.1, A5, A6, A3.2 | Exercise intake, status, dependencies, comments, edits and reopening through the shared contract with unchanged Jira behavior. |
| 69 | [H1.3] Append a Jira comment for each workflow step | H1.2 | Preserve previous step comments and the final report. Distinguish repeated steps from delivery retries and reconcile uncertain writes. |
| 70 | [H1.4] Connect an authorized repository with GitHub App | B1.1 | Validate selected repository access, renew installation tokens, handle revocation and preserve identity after renames. |
| 71 | [H1.5] Admit signed GitHub Issues through the scheduler | H1.2, H1.4, A4.2, B2.1 | Admit eligible `ready-for-agent` issues once, check native blockers and supported fallback text, and recover missed events every 15 minutes within rate limits. |
| 72 | [H1.6] Publish GitHub Run progress and closure | H1.3, H1.5 | Apply all eight status mappings, append one comment per step and close with a Run summary only after verified delivery. Ignore comment commands. |
| 73 | [H1.7] Recover edited, closed and reopened GitHub Tasks | H1.6 | Replan edits, support label and dashboard recovery, reconcile manual cancellation safely and allocate a new Run only on renewed eligibility. |
| 74 | [H1.8] Show tracker identity on every Task view | H1.5 | Show source badges and correct external links in queue, detail, health and reports. Distinguish identical numbers across repositories. |
| 75 | [H2.1] Manage personal subscriptions in User Profile | C1.1, C4, F4 | Bind accounts to verified owners, safely resolve preexisting unowned accounts, and support connection, testing and confirmed disconnection without exposing secrets. |
| 76 | [H2.2] Grant and revoke subscription access per Project | H2.1, C1.2 | Offer all, selected or no Projects. Start with an empty selection. Require owner consent, show admins status only and recheck grants before calls. |
| 77 | [H2.3] Prioritize authorized accounts in Project Profile | H2.2, B5.2 | Choose eligible accounts across owners in order, report usage separately and preserve billing, shared quota limits and review restrictions on fallback. |
| 78 | [H2.4] Manage shared integration secrets in Apps | C1.2 | Test and rotate encrypted credentials with fresh authentication, confirmation and redacted audit evidence. Show connection, origin and signature status for Jira, GitHub and Slack. |
| 79 | [H2.5] Review and restore critical settings changes | C1.2 | Show affected Task counts, confirm changes and record actor, time, Projects and safe values. Restore through validation and require fresh secret entry. |
| 80 | [H2.6] Inherit budget and scheduling defaults from Apps | H2.5, B4, A4.2, A1.2 | Propagate defaults, label inherited values and restore overrides. Enforce global ceilings, priority, conflict rules and WIP changes on subsequent admission. |
| 81 | [H2.7] Manage Project policies and assignments | H2.2, H2.5, B2.2, F5 | Apply privacy and revocations before the next call, preferences on new Runs and approved limits at budget checks. Revoke single-provider exceptions and preview assignments. |
| 82 | [H2.8] Create and activate a Project from a draft | H2.6, H2.7, B1.2, A6 | Support the eight-step wizard for Jira with safe defaults in steps 3–7, real readiness checks and explicit activation. Allow saving incomplete drafts. |
| 83 | [H2.9] Configure Project tracker and repository changes | H2.8, H1.5 | Offer GitHub Issues in the wizard and profile, one tracker per Project, optional trigger labels and automatic Run numbering. Block target changes while Runs are active. |
| 84 | [H2.10] Archive and reactivate Projects safely | C1.2, C3.2 | Stop admissions, offer finish or cancel for active Runs and preserve historical reports, spend and audit records through reactivation. Exclude permanent deletion. |
| 85 | [H2.11] Manage users, Project roles and personal sessions | C1.2 | Manage scoped membership and active sessions, restrict Owner grants and verify role changes on the next protected action. |
| 86 | [H2.12] Manage backup assurance in Apps | D3.2, D3.3, C1.2 | Start backups, inspect retention and destination, verify integrity and run isolated rehearsals. Keep live restore outside the dashboard. |
| 87 | [H2.13] Expose emergency controls at the correct scope | C3.2, C3.4, C1.2 | Provide authorized Project and global controls in settings and on the dashboard with confirmation, status and audit history. |
