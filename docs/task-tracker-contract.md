# Stable Tasks and tracker contract (#149)

A Task's immutable internal identity is `task_tracker_identities.task_id` (UUID),
not a Jira issue number, repository name, or a Run number. A tracker reference is
qualified by registered Project and provider. Migration 064 assigns IDs to
existing Jira Run/event/proposal references without changing any historical
Jira key, Run number, workflow/execution ID, event, report, or link.

A verified Jira issue read during admission binds its immutable issue ID to the
Task. Later reads cannot silently change that ID or bind the same issue ID to
a different reference in the same Project. Repository name changes alone have
no effect. Existing historical references remain valid; moving an issue to a
different Jira key or tenant is not inferred from user text and requires explicit
operator reconciliation. A legacy task for which Jira did not return the issue ID
still has a stable internal Task ID; old historical history is not rewritten.

`IssueTracker` in `src/task-tracker.ts` is the shared boundary for Jira issue
reads, changes, transitions, search/dependencies, reopen history and comments.
The current Jira client translates these operations into existing Jira URLs,
with existing registered-project routing, response classification, auth and
reopen fencing; the raw signed webhook and historical Temporal workflow inputs
are unchanged. GitHub parity is deliberately separate (#150–152).

The existing Run event response adds `taskId` (null when no stable record
exists). The proposal response adds the same Task ID and tracker-neutral
`proposalIdentity`: SHA-256 of stable source Task ID and canonical proposal
fingerprint, independent of Run and tracker URL. The existing proposal labels
and Jira marker remain usable for reconciliation. PostgreSQL serializes a
proposal identity across workers; a repeated proposal in a later Run reuses
the prior target and existing successful notification evidence, and records
the new Run. An intent is committed before create; ambiguous requests are
reconciled by marker, not blindly retried. Explicit HTTP rejection is distinct.
Existing inactive/human-activation rules and role budgets remain unchanged.

The existing 15-minute Jira reconciliation projects durable reached-step
evidence into one append-only Jira comment for each distinct Run/execution/step.
The existing intake marker is recognized as step 1, without rewriting its
historical body. Every new step has a versioned property with Task ID, Run,
workflow/execution ID and step number. Comments are deliberately neutral
reached-step evidence, not raw model output or a mutable status record. The
full Run outcome/final report remains separate and unchanged. A quick reopen
does not discard unsent step evidence: older admitted executions with a bound
immutable issue ID can have immutable history appended by the current Task's
reconciler, without transitioning or editing the old Run. Legacy history with
no verified issue ID remains intact rather than guessing an association.

Before writing, the reconciler verifies the current issue's Project/reference,
Run, immutable tracker identity and engagement state under the existing reopen
fence. The delivery reservation is committed first; loss of acknowledgement
or delayed indexing never permits an automatic duplicate. Definite connection refusal, DNS resolution failures and HTTP 429 can release
an unsent reservation. A separately reserved final
report comment also reconciles lost acknowledgements. If Jira never makes an
ambiguous marker visible, operator reconciliation is required; no blind resend.
The final report still uses its existing own marker and closure status. A step
projection outage is audited and retried independently of authoritative Jira
cancellation, status correction and recovery.

Task IDs are included in existing Run-scoped telemetry when known. Lookup and
collector failures do not prevent business execution; legacy Run trace,
workflow and step correlation and all accounting/usage semantics are intact.
No new provider call, billing allocation, or Temporal workflow command is
introduced. No live Jira or Slack credentials/production deployment are
required to verify the feature: the test suite uses synthetic Jira callbacks,
real isolated PostgreSQL roles, concurrent workers, Temporal and historical replay.
