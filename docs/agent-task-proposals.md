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
