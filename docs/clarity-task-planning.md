# Clarity gate and Task planning

The Lead evaluates the Definition of Ready at the clarity gate before dispatching the Planner. The check uses the orchestrator's global planning standards and the project-specific overrides supplied for the Task. Global standards require a title, description and acceptance criteria; a project can additionally require affected paths and add required specification sections or Planner instructions. Project overrides are recorded with the plan so later reviews can see exactly which rules were applied.

## Missing information

A complete Task proceeds directly to planning. When required information is missing, the Lead keeps the clarity gate open and sends the authorized supervisor a Slack direct message through the existing n8n decision path. The message contains the missing fields and two bound actions:

- **Grill** opens a Slack modal for the supervisor's answers. The Lead stores the `grill` decision and answer, then includes the answer in the Planner context.
- **Start as is** records the supervisor's deliberate choice to continue without the missing information.

Both choices are persisted in `human_decisions` with the Run, gate and revision binding. The stored Task plan also records whether the clarity check was complete and which path the supervisor chose. As with other human gates, reminders repeat after 24 hours and then every 7 days; nothing is cancelled automatically. Internally generated evidence links use `PC_ERWIN_PUBLIC_API_URL`; Compose defaults it to the local API and loopback HTTP is allowed only for that local evidence base.

## Agent Planner output

The Planner role runs through ACP when `CLAUDE_CODE_ACP_COMMAND` is configured. That setting now enables the ACP planning path; the executable adapter, arguments, account credential-store home and model come from the Run's pinned assignment and connected subscription account rather than ambient worker configuration. `CLAUDE_CODE_ACP_WORKSPACE` is required with the command and selects the target project workspace. The client provides project-file reads plus host-mediated writes to only the four scoped plan artifacts, disables terminal use, and rejects every permission request. The pinned model is sent as an ACP initial session config option and must be confirmed by the agent; missing pins, disconnected accounts, provider mismatches or unsupported model selection fail closed. Without ACP planning configuration, local simulation uses the deterministic fixture Planner so Compose verification needs no external credential.

The accepted plan has exactly four fields:

- `specification`
- `acceptanceCriteria`
- `subtasks`
- `intendedFiles`

Any extra field, missing field, unsafe path or subtask file absent from `intendedFiles` rejects the plan before persistence. The only permitted Planner write scope is:

- `specs/<JIRA-KEY>/specification.md`
- `specs/<JIRA-KEY>/acceptance-criteria.md`
- `specs/<JIRA-KEY>/subtasks.md`
- `specs/<JIRA-KEY>/intended-files.json`

Project code remains read-only. Direct Planner writes are staged by the host and limited to the four scoped artifact paths. After validation, the host publishes the validated artifacts before storing the immutable plan; if an Activity retry occurs, the first stored plan is reused and artifacts are rewritten from it rather than from the retry's new output. The validated plan, its SHA-256, applied standards, clarity resolution, Planner identity and write scope are inserted once per Run into `task_plans`. Read it with:

```text
GET /runs/:jiraKey/:run/plan
```

The plan step also reassesses native versus subagent-driven execution using the actual subtasks and the Run's pinned Stage 1 rules.

## Risk-labelled work

If triage marked the Task as risk-labelled, production of the plan is not enough to start implementation. The Lead leaves the plan step open, sends a Slack approval request bound to the plan hash and linking to `GET /runs/:jiraKey/:run/plan`, and waits for the supervisor. Approval records the decision and allows implementation to start; rejection ends the Run before implementation. Without a configured supervisor the Run fails closed before implementation. Before the Implementer path starts, the Lead verifies that the approval still matches the current plan hash and invokes the independent [acceptance Test writer](acceptance-test-writer.md); its failing tests must be recorded first. Risk-labelled work reassessed to `subagent-driven` then continues through [subagent child execution](subagent-execution.md).
