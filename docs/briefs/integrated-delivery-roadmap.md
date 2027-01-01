# Integrated delivery roadmap

Use this plan for delivery sequencing and release decisions across [GitHub issues](https://github.com/35HaRRy/Project-Commander-Erwin/issues) #112–153 and #171–202. GitHub holds live status, acceptance criteria and native dependencies. The matrix below uses GitHub issue numbers throughout.

This plan extends the [production decisions](production-readiness-decisions.md) and replaces the [five-phase sequencing table](production-readiness-compact.md). Retain the [Project glossary](../PC%20Erwin.md#2-glossary) and the architectural decisions it references. Delivery phases here differ from the original [development roadmap](../02-pc-erwin-yol-haritasi.md) and from Stage 1 and Stage 2 decision policies.

## Release decisions

| Decision | Evidence required |
|---|---|
| Start the controlled pilot | Complete Phases 1–3, F4 of #129 and F6 of #144. Verify trace correlation, model usage and settlement, tool restrictions, sandbox isolation, eligibility of the selected models, Emergency Stop and recovery. The supervisor records F4 evidence separately because #129 also includes F5. |
| Complete the pilot (#194) | Follow five distinct low-risk Tasks from Ready to verified closure. Retain PRs, CI, review, human approval, costs and outcomes. Retain failed attempts as evidence and replace them in the successful sample. Simulations do not count. Complete #209 live Claude Code validation before #194. |
| General availability | Complete Phases 1–5 and #194. Confirm no unresolved critical security or data-integrity defect, a successful backup and isolated restore, and real evidence of human gates and budget enforcement. Phase 6 work other than #194, Phase 7 and optional extensions can follow release. |
| Calibrate (#196) | Measure at least 30 days starting with the first successful pilot Task. Complete the assessment after #194. Compare model and role success, native and child work, cost per Task and merged PR, CI, reviews, human wait and interventions, quota pressure, retries and escalations. Report sample sizes. Defer unsupported changes and schedule reassessment. Require human review before changing policy. |

## Implementation order and parallel work

Phase order sets priority. Start an executable issue when its technical prerequisites are satisfied, its Project permits dispatch and capacity is available. Check the planner's file list before working in parallel. Serialize shared modules and state. Tracking parents #112, #113 and #114 never enter the execution queue.

1. **Start with #175.** Establish the event contract, exporter and coverage of existing paths. Continue active PRs and tests under their original acceptance criteria. Independent accessibility work and #195 research can proceed alongside telemetry.
2. **Run the following branches concurrently where possible.** The arrows below point from prerequisite to consumer. The matrix contains additional prerequisites, including completed work.

```mermaid
flowchart TD
    T["#175 Telemetry"] --> R["#171 Roles"]
    T --> B["#140 Settlement"]
    B --> A["#147 Decision queue"]
    A --> P["#174 Tool permissions"]
    R --> P
    R --> U["#178 Untrusted content"]
    P --> W["#177 Workspace protection"]
    U --> C["#138 Child execution"]
    W --> C
    T --> G["#180 Git checkpoints"]
    C --> I["#145 Integration"]
    G --> I
    I --> D["#150 Verified delivery"]
    D --> V["#194 Pilot"]
    T --> N["#209 live Claude validation"]
    N --> V
    T --> Q["#141 Capacity"]
    Q --> L["#228 Authorized real quota verification"]
    N --> L
    Y["#195 Provider research"] --> L
    Q --> F["#184 Refusals"]
    F --> V
    T --> H["#149 Tracker contract"]
    H --> J["#151 GitHub intake"]
    J --> K["#152 GitHub delivery"]
```

3. **Prioritize shared prerequisites across milestones.** Phase 3 decision handling (#147) enables Phase 1 permissions (#174). Waiting for an entire milestone to close before starting the next would stall delivery. While those gates progress, work on recovery (#180), holds (#176), scheduling (#126) and the separately authorized tracker migration (#149).
4. **Prepare pilot evidence in parallel.** Run the restore rehearsal, check F4 and F6, and validate policy and usage evidence. Begin #194 as soon as its release criteria, including #209, pass. Track the 30-day window immediately. Finish dashboard and GitHub coverage for general availability.
5. **Extend the system without moving release gates.** Weekly updates and stale PR checks can start from #187 once their individual gates pass. CI repair and merged-PR analysis require #188. Goal proposals follow #149. Keep optional work on hold.

## Ownership and scope boundaries

| Area | Ownership and handoff |
|---|---|
| Observability | Temporal owns execution state. Code writes the authoritative append-only event log. #175 correlates Claude Code, ACP and Lead activity through OpenTelemetry, including missing coverage on existing paths. #149 preserves legacy correlation when introducing permanent Task IDs. #175 uses offline synthetic ACP/native events through an actual collector; #209 independently requires authorized live Claude Code and managed settings validation before #194 or production activation. #209 is not a development prerequisite. |
| Permissions | #171 defines role limits. #174 applies deny before ask before allow. #177 protects files and commands inside #120 isolation. #178 treats external content as data. Overrides cannot relax global restrictions. |
| Decisions | #147 owns authorization, revision checks and the first valid response across Slack, dashboard and T3 Code. #174, #181 and #190 supply requests; #183 adds a channel. Reject stale answers even after reconnect. |
| Routing | #132 owns provider eligibility and ADR-0013 consent. #141 handles capacity, outages, operator-selected fallback modes and Task-specific paid API consent. #228 tracks actual read-only quota collector validation separately; it remains blocked until #195, #209 and separately authorized provider access. #148 owns grants. #184 handles confirmed capability mismatches only. Stop on safety, policy or ambiguous refusals. #195 gates each new model's activation without blocking policy implementation. |
| Recovery and delivery | #134 preserves workflow state. #180 restores Git content. #145 retains successful siblings and invalidates affected evidence on changes. #150 owns one integrated delivery PR per Task, including repairs (#189) and external workers. A post-merge documentation change requires a separately activated Task (#182). |
| Issue Trackers | Jira can ship first. #149 supplies identity and deduplication. #151 and #152 provide GitHub parity for delivery and proposals from #179, #182, #192 and #193. Create proposals in Awaiting Human with `disengaged`. Comment text never executes commands. #188 may match authenticated events to predefined workflows; reject bot echoes and replay. |
| Operations | #139 enforces global and Project controls. Emergency Stop takes precedence over Emergency Pause. Pause Intake only affects new Runs. #176 holds individual steps; #146 exposes those controls in Apps. Releasing a narrower hold preserves broader restrictions. |
| Automation | #187 reuses #126, #140 and #141. Enforce WIP, capacity, budget, rate, approval and emergency controls on retries. #188 verifies event identity through #127. #189–192 own separate outcomes. |

### Definition of Done for instrumented work

Trace relevant transitions, failures and retries. Preserve applicable Project, Task ID, Task reference, Run, workflow, step, session, prompt and tool identifiers. Measure duration, usage and cost without double counting. Count skill invocations separately. Exclude secrets and sensitive payloads. Demonstrate that an unavailable collector cannot interrupt execution or duplicate authoritative events.

## Changes from the previous breakdown

- Preserve closed history and tracking parents. Protect the original scope of #120, #122, #124, #125, #129, #130, #132 and #142 while PRs or tests are active. #175 covers relevant instrumentation gaps.
- Keep the five existing milestones. Add validation and improvement, then automation. GitHub milestone IDs reflect creation order: Phase 6 uses ID 7, Phase 7 uses ID 8, and the optional milestone retains ID 6.
- Critical covers safety and foundational delivery. High covers production features. Medium covers improvement and automation. Low identifies optional extensions.
- Keep #197–202 `optional`, `priority:low` and `disengaged`, without `ready-for-agent`. After core delivery, a human must explicitly select an extension, verify its dependencies and authorize activation before restoring eligibility. No release depends on it.

## Dependency matrix

The last column lists direct prerequisites, including completed ones. Read each row as “this issue waits for these issues.” A dash means no native prerequisite. Human decisions, sample windows and partial criteria such as F4 still apply. Status reflects the planning snapshot.

### Phase 1 — Correctness, isolation and operational safety

| Issue | Outcome | Status | Priority | Direct prerequisites |
|---|---|---|---|---|
| [#115](https://github.com/35HaRRy/Project-Commander-Erwin/issues/115) | [E1] Stabilize master CI | Closed | critical | — |
| [#116](https://github.com/35HaRRy/Project-Commander-Erwin/issues/116) | [A2] Prevent false Jira completion | Closed | critical | — |
| [#117](https://github.com/35HaRRy/Project-Commander-Erwin/issues/117) | [B1] Enforce Project isolation through delivery | Closed | critical | — |
| [#119](https://github.com/35HaRRy/Project-Commander-Erwin/issues/119) | [C4] Restrict adapter launches | Closed | critical | — |
| [#120](https://github.com/35HaRRy/Project-Commander-Erwin/issues/120) | [C5] Remove privileged build access | In progress | critical | — |
| [#121](https://github.com/35HaRRy/Project-Commander-Erwin/issues/121) | [D1] Isolate production installation and credentials | Closed | critical | — |
| [#122](https://github.com/35HaRRy/Project-Commander-Erwin/issues/122) | [D5] Exclude simulations from production | In progress | critical | — |
| [#132](https://github.com/35HaRRy/Project-Commander-Erwin/issues/132) | [B2] Enforce model policy and scoped review consent | In progress | critical | #118 |
| [#139](https://github.com/35HaRRy/Project-Commander-Erwin/issues/139) | [C3] Add durable intake and emergency controls | Closed | critical | #123, #134 |
| [#171](https://github.com/35HaRRy/Project-Commander-Erwin/issues/171) | Define portable agent role contracts and enforce role boundaries | Open | critical | #175 |
| [#173](https://github.com/35HaRRy/Project-Commander-Erwin/issues/173) | Apply global and Project-specific review and approval standards | Open | critical | #175 |
| [#174](https://github.com/35HaRRy/Project-Commander-Erwin/issues/174) | Enforce deterministic tool permission precedence and human escalation | Open | critical | #147, #171 |
| [#175](https://github.com/35HaRRy/Project-Commander-Erwin/issues/175) | Correlate agent and workflow events through OpenTelemetry | Open | critical | — |
| [#177](https://github.com/35HaRRy/Project-Commander-Erwin/issues/177) | Block destructive commands and protect sensitive workspace files | Open | critical | #174 |
| [#178](https://github.com/35HaRRy/Project-Commander-Erwin/issues/178) | Enforce untrusted-content boundaries across agent roles | Open | critical | #171 |

### Phase 2 — Workflows, budgets and reliability

| Issue | Outcome | Status | Priority | Direct prerequisites |
|---|---|---|---|---|
| [#112](https://github.com/35HaRRy/Project-Commander-Erwin/issues/112) | [A1] Deliver subagent work through one verified PR | Tracking | critical | — |
| [#123](https://github.com/35HaRRy/Project-Commander-Erwin/issues/123) | [E2] Replay historical workflows in CI | Closed | critical | — |
| [#124](https://github.com/35HaRRy/Project-Commander-Erwin/issues/124) | [B4] Synchronize Project budget limits | In progress | high | — |
| [#125](https://github.com/35HaRRy/Project-Commander-Erwin/issues/125) | [D2] Bound health checks and database pools | In progress | critical | — |
| [#126](https://github.com/35HaRRy/Project-Commander-Erwin/issues/126) | [D4] Prevent duplicate background work | Open | high | #175 |
| [#134](https://github.com/35HaRRy/Project-Commander-Erwin/issues/134) | [A3] Route recovery and edits to active Jira Runs | Closed | critical | #123 |
| [#135](https://github.com/35HaRRy/Project-Commander-Erwin/issues/135) | [A4] Connect Jira to the scheduler | Closed | critical | #116, #123 |
| [#138](https://github.com/35HaRRy/Project-Commander-Erwin/issues/138) | [A1.1] Execute real child changes under isolation | Open | critical | #117, #120, #123, #132, #171, #174, #177, #178 |
| [#140](https://github.com/35HaRRy/Project-Commander-Erwin/issues/140) | [B3] Settle real model costs and resolve budget holds | Open | critical | #118, #134, #175 |
| [#141](https://github.com/35HaRRy/Project-Commander-Erwin/issues/141) | [B5] Apply capacity decisions to real execution | Open | high | #132, #135, #175 |
| [#228](https://github.com/35HaRRy/Project-Commander-Erwin/issues/228) | Verify actual authorized provider quota readings and reset receipts | Blocked (authorized actual source required) | high | #141, #195, #209 |
| [#145](https://github.com/35HaRRy/Project-Commander-Erwin/issues/145) | [A1.2] Integrate children and recover partial failures | Open | critical | #134, #138, #180 |
| [#150](https://github.com/35HaRRy/Project-Commander-Erwin/issues/150) | [A1.3] Settle child costs and deliver one verified PR | Open | critical | #140, #145 |
| [#172](https://github.com/35HaRRy/Project-Commander-Erwin/issues/172) | Provide reusable planning, implementation and review skills | Open | high | #171 |
| [#176](https://github.com/35HaRRy/Project-Commander-Erwin/issues/176) | Enable safe per-step workflow controls | Open | critical | #175 |
| [#179](https://github.com/35HaRRy/Project-Commander-Erwin/issues/179) | Propose prerequisite Tasks when isolated builds cannot proceed | Open | high | #175 |
| [#180](https://github.com/35HaRRy/Project-Commander-Erwin/issues/180) | Restore Run workspaces from durable step-level Git checkpoints | Open | critical | #175 |
| [#181](https://github.com/35HaRRy/Project-Commander-Erwin/issues/181) | Support explicit Needs Discussion review outcomes | Open | high | #147 |
| [#184](https://github.com/35HaRRy/Project-Commander-Erwin/issues/184) | Route eligible model refusals through approved fallbacks | Open | high | #132, #141 |

### Phase 3 — Remote access, recovery and release assurance

| Issue | Outcome | Status | Priority | Direct prerequisites |
|---|---|---|---|---|
| [#118](https://github.com/35HaRRy/Project-Commander-Erwin/issues/118) | [C1] Authenticate users and services and enforce Project roles | Closed | critical | — |
| [#127](https://github.com/35HaRRy/Project-Commander-Erwin/issues/127) | [C6] Harden HTTP and webhook boundaries | Open | high | #175 |
| [#128](https://github.com/35HaRRy/Project-Commander-Erwin/issues/128) | [D3] Extend backup and recovery without paid overage | Open | high | #175 |
| [#137](https://github.com/35HaRRy/Project-Commander-Erwin/issues/137) | [C2] Implement secure dashboard and evidence links; isolated HTTPS acceptance | Closed | critical | #118, #121, #122, #127 |
| [#225](https://github.com/35HaRRy/Project-Commander-Erwin/issues/225) | [C2 operator proof] Verify public DNS, HTTPS, automatic certificate renewal and authorized live connectivity | Human | critical | #137 |
| [#142](https://github.com/35HaRRy/Project-Commander-Erwin/issues/142) | [A5, A6] Allocate initial and reopened Jira Runs | In progress | high | #135 |
| [#143](https://github.com/35HaRRy/Project-Commander-Erwin/issues/143) | [E3] Verify production contracts and streamline CI | Open | high | #118, #134, #137 |
| [#147](https://github.com/35HaRRy/Project-Commander-Erwin/issues/147) | [C7] Complete the cross-channel approval queue | Open | high | #118, #140 |
| [#182](https://github.com/35HaRRy/Project-Commander-Erwin/issues/182) | Generate reviewable documentation updates after merge | Open | high | #175 |
| [#195](https://github.com/35HaRRy/Project-Commander-Erwin/issues/195) | Verify model pricing, availability and data-use terms | Human | critical | — |

### Phase 4 — Dashboard safety, navigation and accessibility

| Issue | Outcome | Status | Priority | Direct prerequisites |
|---|---|---|---|---|
| [#129](https://github.com/35HaRRy/Project-Commander-Erwin/issues/129) | [F4, F5] Prevent unsafe account and assignment changes | In progress | critical | — |
| [#130](https://github.com/35HaRRy/Project-Commander-Erwin/issues/130) | [F1, F2] Repair layout and missing dashboard styles | In progress | critical | — |
| [#131](https://github.com/35HaRRy/Project-Commander-Erwin/issues/131) | [F7, G2, G3] Make navigation and interactive views accessible | Open | high | — |
| [#133](https://github.com/35HaRRy/Project-Commander-Erwin/issues/133) | [F3, F8, G1] Unify accessible Project and operator controls | Open | high | #118 |
| [#144](https://github.com/35HaRRy/Project-Commander-Erwin/issues/144) | [F6] Recover from token and rendering failures | Open | critical | #137 |
| [#183](https://github.com/35HaRRy/Project-Commander-Erwin/issues/183) | Supervise Runs and resolve human decisions through T3 Code | Open | high | #147 |

### Phase 5 — GitHub Issues and scoped settings

| Issue | Outcome | Status | Priority | Direct prerequisites |
|---|---|---|---|---|
| [#113](https://github.com/35HaRRy/Project-Commander-Erwin/issues/113) | [H1] Deliver Tasks from GitHub Issues | Tracking | high | — |
| [#114](https://github.com/35HaRRy/Project-Commander-Erwin/issues/114) | [H2] Manage User Profile, Project Profile and Apps settings | Tracking | high | — |
| [#136](https://github.com/35HaRRy/Project-Commander-Erwin/issues/136) | [H2.2] Version Apps defaults and Project overrides | Open | high | #118, #124, #175 |
| [#146](https://github.com/35HaRRy/Project-Commander-Erwin/issues/146) | [H2.4] Manage shared operations in Apps | Open | high | #118, #128, #136, #139, #176 |
| [#148](https://github.com/35HaRRy/Project-Commander-Erwin/issues/148) | [H2.1] Authorize personal subscriptions for Projects | Open | high | #118, #119, #129, #141 |
| [#149](https://github.com/35HaRRy/Project-Commander-Erwin/issues/149) | [H1.1] Preserve Jira history behind a shared tracker contract | Open | high | #134, #142, #175 |
| [#151](https://github.com/35HaRRy/Project-Commander-Erwin/issues/151) | [H1.2] Admit GitHub Issues safely | Open | high | #117, #132, #149 |
| [#152](https://github.com/35HaRRy/Project-Commander-Erwin/issues/152) | [H1.3] Complete GitHub delivery and recovery | Open | high | #151 |
| [#153](https://github.com/35HaRRy/Project-Commander-Erwin/issues/153) | [H2.3] Configure Projects through their profiles | Open | high | #136, #148, #151 |

### Phase 6 — Production validation and continuous improvement

| Issue | Outcome | Status | Priority | Direct prerequisites |
|---|---|---|---|---|
| [#185](https://github.com/35HaRRy/Project-Commander-Erwin/issues/185) | Maintain semantic memory indexes and retire stale entries | Open | medium | #175 |
| [#186](https://github.com/35HaRRy/Project-Commander-Erwin/issues/186) | Apply approved retro skills to subsequent Runs and measure reuse | Open | medium | #172 |
| [#209](https://github.com/35HaRRy/Project-Commander-Erwin/issues/209) | Validate real Claude Code native telemetry and managed settings | Blocked (authorized real provider access required) | critical | #175 |
| [#194](https://github.com/35HaRRy/Project-Commander-Erwin/issues/194) | Validate five real Tasks through the complete delivery lifecycle | Human | critical | #124, #125, #126, #128, #142, #143, #144, #150, #172, #173, #176, #179, #181, #182, #184, #195, #209 |
| [#196](https://github.com/35HaRRy/Project-Commander-Erwin/issues/196) | Calibrate routing, budget and concurrency policies using first-month evidence | Human | medium | #194 |

### Phase 7 — Automation and Goal workflows

| Issue | Outcome | Status | Priority | Direct prerequisites |
|---|---|---|---|---|
| [#187](https://github.com/35HaRRy/Project-Commander-Erwin/issues/187) | Execute scheduled workflows from validated automation definitions | Open | medium | #126, #140, #141 |
| [#188](https://github.com/35HaRRy/Project-Commander-Erwin/issues/188) | Trigger controlled workflows from GitHub events and webhooks | Open | medium | #127, #187 |
| [#189](https://github.com/35HaRRy/Project-Commander-Erwin/issues/189) | Fix CI failures through a controlled automation | Open | medium | #188 |
| [#190](https://github.com/35HaRRy/Project-Commander-Erwin/issues/190) | Propose weekly dependency updates through scheduled automation | Open | medium | #147, #187 |
| [#191](https://github.com/35HaRRy/Project-Commander-Erwin/issues/191) | Review stale pull requests through scheduled automation | Open | medium | #187 |
| [#192](https://github.com/35HaRRy/Project-Commander-Erwin/issues/192) | Catch bugs in merged pull requests through controlled automation | Open | medium | #188 |
| [#193](https://github.com/35HaRRy/Project-Commander-Erwin/issues/193) | Propose human-approved Tasks from epic-level Goals | Open | medium | #149 |

### Optional — Future Extensions

| Issue | Outcome | Status | Priority | Direct prerequisites |
|---|---|---|---|---|
| [#197](https://github.com/35HaRRy/Project-Commander-Erwin/issues/197) | [Optional] Integrate Devin Review as a non-blocking shadow reviewer | Held | low | #175 |
| [#198](https://github.com/35HaRRy/Project-Commander-Erwin/issues/198) | [Optional] Evaluate and activate JEV decision points incrementally | Held | low | #175 |
| [#199](https://github.com/35HaRRy/Project-Commander-Erwin/issues/199) | [Optional] Add a budget-aware Devin Cloud worker adapter | Held | low | #140, #141 |
| [#200](https://github.com/35HaRRy/Project-Commander-Erwin/issues/200) | [Optional] Add OpenHands as an alternative worker | Held | low | #171, #174 |
| [#201](https://github.com/35HaRRy/Project-Commander-Erwin/issues/201) | [Optional] Keep agent sessions running across T3 Code disconnects | Held | low | #176, #183 |
| [#202](https://github.com/35HaRRy/Project-Commander-Erwin/issues/202) | [Optional] Evaluate LangGraph for reasoning within Temporal activities | Held | low | #175 |

### Versioned Apps policy boundaries (#136)

The Apps defaults page (`/dashboard/settings/apps`) and its Project-scoped
variant manage a **nonsecret restrictive overlay**; they do not replace role
assignments, authenticated operator decisions, kill switches, provider
capacity/paid-API gates, or budget accounts. No change is required to migrate
an existing installation: absent fields leave existing controls authoritative.

- The global Apps values are inherited by every Project; a Project can
  further reduce monthly/Task budget caps (whole micro-USD), queued WIP,
  children per approved plan, and children per parallel group. A higher
  numeric priority floor only demotes queue order (not the recorded Jira
  priority or the independent provider quota policy). File/module/dependency
  conflict locks never turn off; the stricter policy serializes new Project
  Tasks.
- Effective overlay fields report their source. All applicable legacy
  account ceilings, buffers, global/module WIP, holds and safety rules still
  apply, even when more restrictive than the overlay. Preview before/after
  values for the selected Project, or every registered Project for an Apps
  default change. Apply via a fresh authenticated human administrator,
  CSRF and explicit same-actor exact-revision confirmation. A concurrent
  change invalidates the preview; read again rather than blindly retry.
- Applying/restoring appends an immutable numeric/enum-only policy version
  with verified actor/time, operation and source revision where applicable.
  No arbitrary settings payloads, role/security/secret fields or historical
  credentials are persisted. A historical restore is re-evaluated against
  the current global overlay, and restores cannot remove a current explicit
  zero cap. Existing control holds are never modified by this API.
- New scheduler leases and budget reservations/Task-increase decisions
  resolve the current overlay while a shared policy lock is held. The
  exclusive settings write cannot race admission. Existing reservations
  and admitted child generations remain immutable; no cancellation, spend,
  or retrospective budget settlement is triggered by a config change.
  New child-generation creation constrains persisted schedules under the
  same lock (splitting independent groups without changing budget allocation,
  dependencies, write claims or review requirements). #138 must reuse that
  admission boundary for real children; this does not activate any real
  adapter or change tool permissions.
