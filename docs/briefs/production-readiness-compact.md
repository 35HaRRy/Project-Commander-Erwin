# Production readiness — published GitHub issues

> Historical five-phase baseline. Use the [integrated delivery roadmap](integrated-delivery-roadmap.md) for current scope, dependencies and release gates. The numbers in the tables below are local to this snapshot.

Published in [five milestones](https://github.com/35HaRRy/Project-Commander-Erwin/milestones) as 39 executable issues (#115–#153) and three tracking parents (A1 #112, H1 #113, H2 #114). This supersedes the [87-row draft](production-readiness-issues.md). The [approved decisions](production-readiness-decisions.md) still apply. Table numbers and blockers are local references; use the bracketed codes to find the corresponding GitHub issues. A dash means no blocking issue.

## What to reuse

Treat existing behavior as regression coverage. Confirm the gap against the current branch before implementation. If the required outcome already passes, record the evidence and omit that work.

| Existing capability | Remaining change |
|---|---|
| Isolated worktrees, sandbox and native implementation (#9, #13) | Remove root and host socket access; use the existing engine for real children. |
| Cancellation and recovery (#12, #35) | Persist holds and apply checkpoints to real Jira Runs. |
| Account connection, tests, disconnection and role inheritance (#25–27) | Enforce ownership and grants, protect disconnection and extend inheritance to settings. |
| Project lifecycle, scheduler and child workflows (#30, #31, #33) | Enforce isolation at execution, dispatch real Tasks and replace simulated child output. |
| Budgets, capacity and fallback (#10, #37–39, #51) | Feed real measurements and decisions into execution and enforce consent. |
| Closure, reconciliation, deployment and backup (#23, #36, #42, #45) | Close only on verified delivery; extend the existing restore and retention tools. |
| Database migration runner (#64) | Move the remaining maintenance exception to the runner; keep a single migration mechanism. |

## Phase 1 — Correctness, isolation and operational safety

| No. | Title | Blocked by | Remaining outcome |
|---:|---|---|---|
| 1 | [E1] Stabilize master CI | — | Reproduce and correct database-disconnect and report timeouts; verify required green checks. |
| 2 | [A2] Prevent false Jira completion | — | Require merge, closure and applicable deployment evidence. Map unsuccessful outcomes correctly and preview operator-approved historical repairs without restarting work. |
| 3 | [B1] Enforce Project isolation through delivery | — | Reject repository mismatches and shared ownership. Use Project workspaces and scoped credentials through merge. |
| 4 | [B2] Enforce model policy and scoped review consent | 21 | Check policy at intake and before every model call. Support ADR-0013 consent under authorized control, including outages and revocation. |
| 5 | [C4] Restrict adapter launches | — | Validate server-approved commands, arguments and paths before launching an existing adapter. |
| 6 | [C5] Remove privileged build access | — | Use a separate rootless VM, fixed unprivileged identity, disk limits and safe cleanup; preserve existing network and resource controls. |
| 7 | [D1] Isolate production installation and credentials | — | Separate Compose profiles, remove unsafe defaults, rotate legacy secrets, harden service restarts and retire owner-level maintenance migrations. |
| 8 | [D5] Exclude simulations from production | — | Remove fixture data and reject simulated writes while preserving test opt-in. |
| 9 | [C3] Add durable intake and emergency controls | 10, 11 | Extend cancellation with scoped holds, safe pause, queued intake, dashboard confirmation and selective resume without reviving cancelled Runs. |

## Phase 2 — Workflows, budgets and reliability

| No. | Title | Blocked by | Remaining outcome |
|---:|---|---|---|
| 10 | [E2] Replay historical workflows in CI | — | Add real histories at legacy wait points and verify compatible upgrades. |
| 11 | [A3] Route recovery and edits to active Jira Runs | 10 | Add missing checkpoints, delivery failure reporting and safe replanning for rejection or changed scope. |
| 12 | [A4] Connect Jira to the scheduler | 2, 10 | Deduplicate intake, route real dispatch through existing WIP and priority rules, check blockers and enforce post-plan conflicts. |
| 13 | [A1.1] Execute real child changes under isolation | 3, 4, 6, 10 | Replace simulated implementation and risk review with isolated branch and test evidence. Enforce child concurrency caps. |
| 14 | [A1.2] Integrate children and recover partial failures | 11, 13 | Test each dependency group, preserve successful siblings and resolve or escalate integration conflicts. |
| 15 | [A1.3] Settle child costs and deliver one verified PR | 14, 16 | Redistribute unused allocations safely, charge once and enable complete delivery with final review and approval. |
| 16 | [B3] Settle real model costs and resolve budget holds | 11, 21 | Replace fixed estimates, distinguish equivalent and additional spend, reconcile late evidence and support approved budget actions. |
| 17 | [B4] Synchronize Project budget limits | — | Resolve legacy differences before applying registered defaults to existing accounts. |
| 18 | [B5] Apply capacity decisions to real execution | 4, 12 | Capture reading age, enforce existing pace and reserve rules, check fallback authorization and require Task-specific paid API consent. |
| 19 | [D2] Bound health checks and database pools | — | Separate liveness and readiness, enforce pool limits and protect long exports. |
| 20 | [D4] Prevent duplicate background work | — | Move scans to Temporal Schedules and reserve notifications before sending across replicas. |

## Phase 3 — Remote access, recovery and release assurance

| No. | Title | Blocked by | Remaining outcome |
|---:|---|---|---|
| 21 | [C1] Authenticate users and services and enforce Project roles | — | Add preauthorized GitHub and Google sign-in, session expiry, scoped service credentials, verified actors and server-side authorization. |
| 22 | [C2] Serve secure dashboard and evidence links | 7, 8, 21, 23 | Expose only approved HTTPS routes, validate origin and proxy, enforce session CSRF and replace loopback links. |
| 23 | [C6] Harden HTTP and webhook boundaries | — | Apply headers, rate limits and mandatory production webhook signatures. |
| 24 | [C7] Complete the cross-channel approval queue | 16, 21 | Add the four missing gates, prioritize rollback and accept only the first authorized Slack or dashboard response. |
| 25 | [D3] Extend backup and recovery without paid overage | — | Stream encrypted backups, preserve legacy restores, prefer verified free off-site storage, show local fallback, alert and exercise the live recovery runbook. |
| 26 | [A5, A6] Allocate initial and reopened Jira Runs | 12 | Write Run 1 or the next eligible number exactly once. Protect existing backlog and prevent stale reconciliation. |
| 27 | [E3] Verify production contracts and streamline CI | 11, 21, 22 | Cover real Jira recovery and negative authorization, reuse one build and enforce dependency and secret scans. |

## Phase 4 — Dashboard safety, navigation and accessibility

| No. | Title | Blocked by | Remaining outcome |
|---:|---|---|---|
| 28 | [F6] Recover from token and rendering failures | 22 | Retry stale CSRF once without duplicate decisions and recover from page failures. Required for pilot. |
| 29 | [F4, F5] Prevent unsafe account and assignment changes | — | Confirm disconnection with affected Run count and invalidate edited assignment previews. Only F4 is a pilot gate. |
| 30 | [F1, F2] Repair layout and missing dashboard styles | — | Restore all budget page states, landmarks, KPI, notice, evidence and badge styles with visual checks. |
| 31 | [F3, F8, G1] Unify accessible Project and operator controls | 21 | Preserve keyboard focus, display verified identity, fix mobile layout, background refresh and WIP navigation. |
| 32 | [F7, G2, G3] Make navigation and interactive views accessible | — | Preserve URL state, show unknown routes, expose health buttons and fix tab navigation and refresh labels. |

## Phase 5 — GitHub Issues and scoped settings

| No. | Title | Blocked by | Remaining outcome |
|---:|---|---|---|
| 33 | [H1.1] Preserve Jira history behind a shared tracker contract | 11, 26 | Introduce stable Task identities and append a comment per step without duplicating retries. |
| 34 | [H1.2] Admit GitHub Issues safely | 3, 4, 33 | Add GitHub App access, signed intake, reconciliation, native dependencies and scheduler dispatch. |
| 35 | [H1.3] Complete GitHub delivery and recovery | 34 | Synchronize statuses, step comments, closure, edits, cancellation and reopening. Show source links across views. Exclude comment commands. |
| 36 | [H2.1] Authorize personal subscriptions for Projects | 5, 18, 21, 29 | Bind accounts to owners, migrate unowned accounts safely, enforce grants, prioritize authorized accounts and report their usage. |
| 37 | [H2.2] Version Apps defaults and Project overrides | 17, 21 | Extend inheritance to budgets and scheduling. Preview impacts, apply changes at approved boundaries and restore audited versions without exposing secrets. |
| 38 | [H2.3] Configure Projects through their profiles | 34, 36, 37 | Add a prefilled draft wizard, tracker choice, readiness and policy controls, scoped membership, archive and reactivation over existing lifecycle operations. |
| 39 | [H2.4] Manage shared operations in Apps | 9, 21, 25, 37 | Expose secure integrations, global controls, user administration and backup assurance. Keep live restore outside the dashboard. |
