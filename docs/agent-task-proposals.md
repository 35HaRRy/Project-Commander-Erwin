# Agent Task proposals

Agent-created follow-up work implements [ADR-0008](architecture/0008-agent-created-tasks.md). The Lead collects structured proposals from the implementer and non-blocking independent review findings, then processes them after merge.

## Eligible and prohibited proposals

Eligible proposal kinds are `unrelated-finding`, `split`, `prerequisite` and `review-follow-up`. Before creating Jira work, the processor searches the proposal project for the content fingerprint label and a title-similar Task. A matching agent proposal is reconciled instead of duplicated; title-similar human work is recorded as already covering the finding without changing that Task.

`rejection`, `in-scope-work` and `budget-extension` are never delegated. They are durably recorded as kept in the original Run.

## Activation

A newly created proposal is a Jira Task in **Awaiting Human** with the `disengaged` label. n8n Slack delivery tells the supervisor to activate it by removing `disengaged` and moving the Task to **Ready**. Jira intake admits it only in that final state.

Proposal evidence is stored in `agent_task_proposals` and exposed at `GET /runs/:jiraKey/:run/agent-task-proposals`.

## Configuration

Set `AGENT_TASK_PROPOSALS_ENABLED=true` on the worker together with the following values. When the flag is not enabled, the implementer is not asked to emit proposal JSON and creatable proposal output is ignored; prohibited kinds are still recorded as kept in the original Run:

- `JIRA_BASE_URL` — the Jira site base URL used for browse links;
- `JIRA_PROPOSAL_PROJECT_KEY` — the project in which proposal Tasks are created;
- `JIRA_EMAIL` and `JIRA_API_TOKEN` — the existing Jira integration credentials;
- `JIRA_CLOUD_ID` — optional cloud ID for the Atlassian API gateway;
- `JIRA_RUN_FIELD` — the Run number field also used by Jira intake; new proposals start at Run 1;
- `N8N_DECISION_URL` and `N8N_DECISION_TOKEN` — the existing Slack delivery webhook.

Proposal processing fails closed when creatable proposals exist without this configuration. Runs that only record prohibited proposal kinds do not call Jira or Slack.


## Confirmed missing isolated-build prerequisites (#179)

Unlike ordinary follow-ups, a prerequisite may block implementation **before** any PR publication or merge, including risk Test Writer acceptance builds and CI, independent-review, human-rejection and merge-conflict corrections. An explicit `PREREQUISITE:` diagnostic from a completed failing isolated command is only a candidate. The worker must observe the same candidate twice on the unchanged clean Git checkpoint, with distinct retained build evidence. Test failures, timeouts, sandbox/credential/resource failures, ambiguous or changing diagnostics do not qualify. An ordinary failing test still follows the existing TDD/correction gates.

The code creates a source-Task-scoped proposal using the existing Jira proposal contract only if the configured tracker and supervisor match the source Project. The title and summary are code-owned and contain the Task reference and diagnostic fingerprint, never command output, raw diagnostics, paths or credentials. Inspect the source Run's private build evidence before any activation. A failed or unconfigured proposal handoff never allows implementation to proceed. A linked proposal created by Erwin remains **Awaiting Human** with **disengaged**; only an authorized human can activate it.

The source Task and fingerprint are serialized in PostgreSQL across Runs. A create reservation is recorded before a remote create attempt; a lost response reconciles the fingerprint instead of re-creating blindly, while definitive Jira rejection or host-proven cancellation before create dispatch releases the reservation for a later authorized retry. The distinct supervisor notification is stored in `build_prerequisite_notifications` as a pending private outbox entry, with no delivery claim: live delivery through an authorized consumer is a separate operational gate. GitHub tracker parity and stable Task identity remain dependent on #149–152. The synthetic CI fixtures do not make real Jira or Slack calls.
